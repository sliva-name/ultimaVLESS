// Writes resources/app-update.yml inside an unpacked Windows directory
// before two-stage electron-builder packaging (--dir -> SignPath -> --prepackaged).
// electron-builder only generates app-update.yml during doPack when an NSIS
// target is present, and --prepackaged skips doPack.
//
// Usage: node scripts/ensure-windows-app-update-yml.mjs <win-unpacked-dir> [package-json-path]

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');

function sanitizeUpdaterName(name) {
  return String(name)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
}

function resolveGitHubPublishConfig(packageJson) {
  const publish = packageJson.build?.publish;
  const entries = Array.isArray(publish) ? publish : publish ? [publish] : [];
  const githubEntry = entries.find(
    (entry) =>
      entry && typeof entry === 'object' && entry.provider === 'github',
  );
  if (!githubEntry || !githubEntry.owner || !githubEntry.repo) {
    throw new Error(
      'package.json build.publish must contain a github provider with owner and repo',
    );
  }
  return githubEntry;
}

export function ensureWindowsAppUpdateYml(
  appOutDir,
  packageJsonPath = path.resolve('package.json'),
) {
  const resolvedAppDir = path.resolve(appOutDir);
  const resourcesDir = path.join(resolvedAppDir, 'resources');
  if (
    !fs.existsSync(resourcesDir) ||
    !fs.statSync(resourcesDir).isDirectory()
  ) {
    throw new Error(
      `Expected unpacked Electron resources directory at ${resourcesDir}`,
    );
  }

  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  if (!packageJson.name) {
    throw new Error(`Missing package name in ${packageJsonPath}`);
  }

  const publishEntry = resolveGitHubPublishConfig(packageJson);
  const updateConfig = {
    owner: publishEntry.owner,
    repo: publishEntry.repo,
    provider: publishEntry.provider,
    ...(publishEntry.releaseType
      ? { releaseType: publishEntry.releaseType }
      : {}),
    updaterCacheDirName: `${sanitizeUpdaterName(packageJson.name)}-updater`,
  };

  const publisherName =
    publishEntry.publisherName ?? packageJson.build?.win?.publisherName;
  if (typeof publisherName === 'string' && publisherName.trim().length > 0) {
    updateConfig.publisherName = [publisherName.trim()];
  } else if (Array.isArray(publisherName) && publisherName.length > 0) {
    updateConfig.publisherName = publisherName;
  }

  const outputPath = path.join(resourcesDir, 'app-update.yml');
  const serialized = yaml.dump(updateConfig, {
    lineWidth: 8000,
    skipInvalid: false,
    noRefs: false,
  });
  fs.writeFileSync(outputPath, serialized, 'utf8');
  return { outputPath, updateConfig };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const appOutDir = process.argv[2];
  const packageJsonPath = process.argv[3] || path.resolve('package.json');
  if (!appOutDir) {
    console.error(
      'Usage: node scripts/ensure-windows-app-update-yml.mjs <win-unpacked-dir> [package-json-path]',
    );
    process.exit(1);
  }
  const { outputPath } = ensureWindowsAppUpdateYml(appOutDir, packageJsonPath);
  console.log(`Wrote ${outputPath}`);
}
