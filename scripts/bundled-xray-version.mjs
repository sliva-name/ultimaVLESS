import fs from 'node:fs';

export function bundledXrayVersion() {
  const constants = fs.readFileSync(
    new URL('../src/shared/constants.ts', import.meta.url),
    'utf8',
  );
  const match = /BUNDLED_XRAY_VERSION\s*=\s*'(v[\d.]+)'/.exec(constants);
  if (!match)
    throw new Error(
      'BUNDLED_XRAY_VERSION not found in src/shared/constants.ts',
    );
  return match[1];
}
