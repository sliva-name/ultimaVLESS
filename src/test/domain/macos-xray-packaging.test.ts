import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { FileMatcher } from 'app-builder-lib/out/fileMatcher';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Arch } from 'electron-builder';

// Use the installed builder's actual resource matcher and copier. The latter
// is a runtime export omitted from its public type declarations.
const require = createRequire(import.meta.url);
const childProcess =
  require('node:child_process') as typeof import('node:child_process');
const verifyMacosXray =
  require('../../../scripts/verify-macos-xray.cjs') as (context: {
    electronPlatformName: string;
    arch: Arch;
    appOutDir: string;
    packager: { appInfo: { productFilename: string } };
  }) => void;
const { getFileMatchers, copyFiles } =
  require('app-builder-lib/out/fileMatcher') as typeof import('app-builder-lib/out/fileMatcher') & {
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

describe('verify-macos-xray afterPack hook', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [Arch.x64, 'x86_64'],
    [Arch.arm64, 'arm64'],
  ])(
    'passes the binary path before -verify_arch for darwin/%s',
    (arch, expectedCpu) => {
      const spy = vi
        .spyOn(childProcess, 'execFileSync')
        .mockReturnValue(Buffer.alloc(0));
      const appOutDir = path.join('/tmp', 'release', 'mac');

      verifyMacosXray({
        electronPlatformName: 'darwin',
        arch,
        appOutDir,
        packager: { appInfo: { productFilename: 'UltimaVLESS' } },
      });

      expect(spy).toHaveBeenCalledWith(
        '/usr/bin/lipo',
        [
          path.join(
            appOutDir,
            'UltimaVLESS.app',
            'Contents',
            'Resources',
            'bin',
            'xray',
          ),
          '-verify_arch',
          expectedCpu,
        ],
        { stdio: 'inherit' },
      );
    },
  );

  it('skips non-darwin builds', () => {
    const spy = vi
      .spyOn(childProcess, 'execFileSync')
      .mockReturnValue(Buffer.alloc(0));

    verifyMacosXray({
      electronPlatformName: 'linux',
      arch: Arch.x64,
      appOutDir: '/tmp/release/linux-unpacked',
      packager: { appInfo: { productFilename: 'UltimaVLESS' } },
    });

    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects unsupported macOS architectures before invoking lipo', () => {
    const spy = vi
      .spyOn(childProcess, 'execFileSync')
      .mockReturnValue(Buffer.alloc(0));

    expect(() =>
      verifyMacosXray({
        electronPlatformName: 'darwin',
        arch: Arch.universal,
        appOutDir: '/tmp/release/mac-universal',
        packager: { appInfo: { productFilename: 'UltimaVLESS' } },
      }),
    ).toThrow('Unsupported macOS target architecture');

    expect(spy).not.toHaveBeenCalled();
  });
});
