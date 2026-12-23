import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { FileMatcher } from 'app-builder-lib/out/fileMatcher';
import { describe, it, expect } from 'vitest';

// Use the installed builder's actual resource matcher and copier. The latter
// is a runtime export omitted from its public type declarations.
const { getFileMatchers, copyFiles } = createRequire(import.meta.url)(
  'app-builder-lib/out/fileMatcher',
) as typeof import('app-builder-lib/out/fileMatcher') & {
  copyFiles(
    matchers: FileMatcher[] | null,
    transformer: null,
    hardLink: boolean,
  ): Promise<void>;
};
const { build } = JSON.parse(
  fs.readFileSync(path.resolve('package.json'), 'utf8'),
);

describe('Xray in desktop packages', () => {
  it.each([
    ['mac', 'x64', 'darwin-x64'],
    ['mac', 'arm64', 'darwin-arm64'],
    ['linux', 'x64', 'host'],
  ])(
    'stages the correct core for %s/%s even when the host differs',
    async (platform, arch, expected) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xray-package-'));
      try {
        const bin = path.join(root, 'resources', 'bin');
        for (const cpu of ['darwin-x64', 'darwin-arm64']) {
          fs.mkdirSync(path.join(bin, cpu), { recursive: true });
          fs.writeFileSync(path.join(bin, cpu, 'xray'), cpu);
        }
        fs.writeFileSync(path.join(bin, 'xray'), 'host');
        const dest = path.join(root, 'out', arch, 'Resources');
        const matchers = getFileMatchers(build, 'extraResources', dest, {
          macroExpander: (pattern) => pattern.replaceAll('${arch}', arch),
          customBuildOptions: build[platform],
          globalOutDir: path.join(root, 'out'),
          defaultSrc: root,
        });
        await copyFiles(matchers, null, false);
        expect(fs.readFileSync(path.join(dest, 'bin', 'xray'), 'utf8')).toBe(
          expected,
        );
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
