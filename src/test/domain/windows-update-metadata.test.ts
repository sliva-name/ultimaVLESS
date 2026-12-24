import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureWindowsAppUpdateYml } from '../../../scripts/ensure-windows-app-update-yml.mjs';
import { refreshWindowsUpdateMetadata } from '../../../scripts/refresh-windows-update-metadata.mjs';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml') as {
  load: (input: string) => Record<string, any>;
  dump: (data: unknown) => string;
};

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('ensure-windows-app-update-yml', () => {
  it('generates app-update.yml matching electron-builder format from package.json', () => {
    const appOutDir = createTempDir('ultima-win-unpacked-');
    fs.mkdirSync(path.join(appOutDir, 'resources'), { recursive: true });

    const { outputPath } = ensureWindowsAppUpdateYml(appOutDir);
    const parsed = yaml.load(fs.readFileSync(outputPath, 'utf8'));

    expect(parsed).toEqual({
      owner: 'sliva-name',
      repo: 'ultimaVLESS',
      provider: 'github',
      releaseType: 'release',
      updaterCacheDirName: 'ultima-vless-client-updater',
    });
  });

  it('includes publisherName when configured in win build options', () => {
    const root = createTempDir('ultima-win-pub-');
    const appOutDir = path.join(root, 'win-unpacked');
    fs.mkdirSync(path.join(appOutDir, 'resources'), { recursive: true });
    const pkgPath = path.join(root, 'package.json');
    fs.writeFileSync(
      pkgPath,
      JSON.stringify({
        name: 'ultima-vless-client',
        build: {
          publish: [
            {
              provider: 'github',
              owner: 'sliva-name',
              repo: 'ultimaVLESS',
              releaseType: 'release',
            },
          ],
          win: {
            publisherName: 'SignPath Foundation',
          },
        },
      }),
    );

    const { outputPath } = ensureWindowsAppUpdateYml(appOutDir, pkgPath);
    const parsed = yaml.load(fs.readFileSync(outputPath, 'utf8'));

    expect(parsed.publisherName).toEqual(['SignPath Foundation']);
  });

  it('throws when the unpacked resources directory does not exist', () => {
    const emptyDir = createTempDir('ultima-win-empty-');
    expect(() => ensureWindowsAppUpdateYml(emptyDir)).toThrow(
      'Expected unpacked Electron resources directory',
    );
  });
});

describe('refresh-windows-update-metadata', () => {
  it('rebuilds .blockmap and updates sha512 and size in latest.yml after signing', async () => {
    const releaseRoot = createTempDir('ultima-win-release-');
    const versionDir = path.join(releaseRoot, '7.33.2');
    fs.mkdirSync(versionDir, { recursive: true });

    const installerName = 'UltimaVLESS-Setup-7.33.2.exe';
    const installerPath = path.join(versionDir, installerName);
    const blockMapPath = `${installerPath}.blockmap`;
    const latestYmlPath = path.join(versionDir, 'latest.yml');

    // Simulate signed installer payload replacing the original unsigned file.
    const signedPayload = Buffer.concat([
      crypto.randomBytes(64 * 1024),
      Buffer.from('SIGNPATH-AUTHENTICODE-SIGNATURE-BLOCK'),
    ]);
    fs.writeFileSync(installerPath, signedPayload);
    fs.writeFileSync(blockMapPath, 'stale-blockmap');
    fs.writeFileSync(
      latestYmlPath,
      yaml.dump({
        version: '7.33.2',
        files: [
          {
            url: installerName,
            sha512: 'stale-sha512==',
            size: 123,
          },
        ],
        path: installerName,
        sha512: 'stale-sha512==',
        releaseDate: '2026-12-24T12:00:00.000Z',
      }),
    );

    const results = await refreshWindowsUpdateMetadata(releaseRoot);
    const expectedSha512 = crypto
      .createHash('sha512')
      .update(signedPayload)
      .digest('base64');

    expect(results).toHaveLength(1);
    expect(results[0].size).toBe(signedPayload.length);
    expect(results[0].sha512).toBe(expectedSha512);

    const refreshedYml = yaml.load(fs.readFileSync(latestYmlPath, 'utf8'));
    expect(refreshedYml.version).toBe('7.33.2');
    expect(refreshedYml.releaseDate).toBe('2026-12-24T12:00:00.000Z');
    expect(refreshedYml.sha512).toBe(expectedSha512);
    expect(refreshedYml.files[0]).toEqual({
      url: installerName,
      sha512: expectedSha512,
      size: signedPayload.length,
    });

    const blockMap = JSON.parse(
      zlib.gunzipSync(fs.readFileSync(blockMapPath)).toString('utf8'),
    ) as {
      version: string;
      files: Array<{ sizes: number[]; checksums: string[] }>;
    };
    expect(blockMap.version).toBe('2');
    expect(blockMap.files).toHaveLength(1);
    const totalChunkBytes = blockMap.files[0].sizes.reduce(
      (sum, chunkSize) => sum + chunkSize,
      0,
    );
    expect(totalChunkBytes).toBe(signedPayload.length);
    expect(blockMap.files[0].checksums).toHaveLength(
      blockMap.files[0].sizes.length,
    );
  });

  it('throws when latest.yml references a missing installer executable', async () => {
    const releaseRoot = createTempDir('ultima-win-missing-');
    fs.writeFileSync(
      path.join(releaseRoot, 'latest.yml'),
      yaml.dump({
        version: '7.33.2',
        files: [
          {
            url: 'UltimaVLESS-Setup-7.33.2.exe',
            sha512: 'stale==',
            size: 1,
          },
        ],
        path: 'UltimaVLESS-Setup-7.33.2.exe',
        sha512: 'stale==',
      }),
    );

    await expect(refreshWindowsUpdateMetadata(releaseRoot)).rejects.toThrow(
      'is missing',
    );
  });
});
