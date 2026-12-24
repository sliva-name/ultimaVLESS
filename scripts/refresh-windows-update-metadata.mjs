// Regenerates Windows NSIS .blockmap files and updates sha512/size entries
// in electron-builder's latest.yml after external code signing (SignPath)
// replaces the unsigned installer executable.
//
// Usage: node scripts/refresh-windows-update-metadata.mjs [release-dir]

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const {
  buildBlockMap,
} = require('app-builder-lib/out/targets/blockmap/blockmap.js');

function findFiles(dir, predicate) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...findFiles(full, predicate));
    } else if (predicate(entry.name)) {
      result.push(full);
    }
  }
  return result;
}

function resolveSafeSibling(baseDir, fileName) {
  if (!fileName || typeof fileName !== 'string') {
    throw new Error('Expected non-empty installer filename in latest.yml');
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, fileName);
  const relative = path.relative(resolvedBase, resolvedTarget);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(
      `Refusing to access installer path outside ${resolvedBase}: ${fileName}`,
    );
  }
  return resolvedTarget;
}

export async function refreshWindowsUpdateMetadata(releaseDir) {
  const resolvedReleaseDir = path.resolve(releaseDir);
  if (!fs.existsSync(resolvedReleaseDir)) {
    throw new Error(`Release directory does not exist: ${resolvedReleaseDir}`);
  }

  const latestYmlFiles = findFiles(
    resolvedReleaseDir,
    (name) => name === 'latest.yml',
  );
  if (latestYmlFiles.length === 0) {
    throw new Error(`No latest.yml found under ${resolvedReleaseDir}`);
  }

  const updated = [];

  for (const latestYmlPath of latestYmlFiles) {
    const dir = path.dirname(latestYmlPath);
    const parsed = yaml.load(fs.readFileSync(latestYmlPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`Invalid YAML content in ${latestYmlPath}`);
    }

    const files = Array.isArray(parsed.files) ? parsed.files : [];
    const exeEntries = files.filter(
      (item) =>
        item &&
        typeof item === 'object' &&
        typeof item.url === 'string' &&
        item.url.toLowerCase().endsWith('.exe'),
    );

    if (exeEntries.length === 0) {
      throw new Error(`No .exe entries found in ${latestYmlPath}`);
    }

    for (const entry of exeEntries) {
      const installerPath = resolveSafeSibling(dir, entry.url);
      if (!fs.existsSync(installerPath)) {
        throw new Error(
          `Installer referenced by ${latestYmlPath} is missing: ${installerPath}`,
        );
      }

      const blockMapPath = `${installerPath}.blockmap`;
      const blockMapResult = await buildBlockMap(
        installerPath,
        'gzip',
        blockMapPath,
      );

      entry.sha512 = blockMapResult.sha512;
      entry.size = blockMapResult.size;

      if (parsed.path === entry.url) {
        parsed.sha512 = blockMapResult.sha512;
      }

      updated.push({
        latestYmlPath,
        installerPath,
        blockMapPath,
        size: blockMapResult.size,
        sha512: blockMapResult.sha512,
      });
    }

    const serialized = yaml.dump(parsed, {
      lineWidth: 8000,
      skipInvalid: false,
      noRefs: false,
    });
    fs.writeFileSync(latestYmlPath, serialized, 'utf8');
  }

  return updated;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const releaseDir = process.argv[2] || 'release';
  const results = await refreshWindowsUpdateMetadata(releaseDir);
  for (const item of results) {
    console.log(
      `Refreshed ${path.basename(item.latestYmlPath)} and ${path.basename(item.blockMapPath)} (${item.size} bytes)`,
    );
  }
}
