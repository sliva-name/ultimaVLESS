import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Arch, build, Platform } from 'electron-builder';
import verifyMacosXray from './verify-macos-xray.cjs';

if (process.platform !== 'darwin')
  throw new Error('Build the Network Extension on macOS');
const smoke = process.argv.includes('--smoke');
const cpu =
  process.argv.find((arg) => arg === 'arm64' || arg === 'x64') ?? process.arch;
if (!['arm64', 'x64'].includes(cpu))
  throw new Error('Unsupported Mac architecture');
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const id = pkg.build.appId;
const provider = id + '.PacketTunnel';
const team = smoke ? 'TESTTEAM00' : (process.env.UV_APPLE_TEAM_ID ?? '');
if (!/^[A-Z0-9]{10}$/.test(team)) throw new Error('Set UV_APPLE_TEAM_ID');
const group = team + '.' + id + '.vpn';
const native = path.resolve('release/mac-vpn-native', cpu);
const output = path.resolve(
  'release',
  pkg.version,
  smoke ? 'smoke' : 'vpn',
  cpu,
);
const usage =
  'UltimaVLESS needs the packet tunnel extension for VPN routing and Kill Switch.';
const networkKey = 'com.apple.developer.networking.networkextension';
const installKey = 'com.apple.developer.system-extension.install';
const packet = 'packet-tunnel-provider-systemextension';

function plist(file, data) {
  execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', file, '-'], {
    input: JSON.stringify(data),
  });
  execFileSync('/usr/bin/plutil', ['-lint', file]);
  return file;
}
function profile(file, bundle) {
  if (smoke) return;
  if (!file || !path.isAbsolute(file))
    throw new Error('Missing provisioning profile for ' + bundle);
  const decoded = execFileSync('/usr/bin/security', ['cms', '-D', '-i', file]);
  const read = (key, type) =>
    execFileSync('/usr/bin/plutil', ['-extract', key, type, '-o', '-', '-'], {
      input: decoded,
      encoding: 'utf8',
    }).trim();
  const entitlements = JSON.parse(read('Entitlements', 'json'));
  const groups = entitlements['com.apple.security.application-groups'];
  if (
    !Array.isArray(groups) ||
    !(groups.includes(group) || groups.includes(team + '.*'))
  ) {
    throw new Error(
      'Enable App Groups for ' + bundle + ' and regenerate its profile',
    );
  }
  if (
    !JSON.parse(read('TeamIdentifier', 'json')).includes(team) ||
    !(Date.parse(read('ExpirationDate', 'raw')) > Date.now()) ||
    entitlements['com.apple.application-identifier'] !== team + '.' + bundle ||
    !entitlements[networkKey]?.includes(packet) ||
    (bundle === id && !entitlements[installKey])
  ) {
    throw new Error(
      'Check Developer ID capabilities and expiration for ' + bundle,
    );
  }
  return file;
}
const hostProfile = profile(process.env.UV_MAC_APP_PROFILE, id);
const providerProfile = profile(process.env.UV_MAC_VPN_PROFILE, provider);
if (!smoke)
  execFileSync('bash', ['scripts/build-macos-vpn.sh', cpu], {
    stdio: 'inherit',
  });
execFileSync(
  process.execPath,
  ['scripts/prepare-xray-assets.mjs', '--platform', 'darwin', '--arch', cpu],
  { stdio: 'inherit' },
);

function permissions(bundle) {
  return plist(path.join(native, bundle + '.plist'), {
    'com.apple.application-identifier': team + '.' + bundle,
    'com.apple.developer.team-identifier': team,
    'com.apple.security.application-groups': [group],
    [networkKey]: [packet],
    ...(bundle === id
      ? {
          [installKey]: true,
          'com.apple.security.cs.allow-jit': true,
        }
      : {
          'com.apple.security.app-sandbox': true,
          'com.apple.security.network.client': true,
          'com.apple.security.network.server': true,
        }),
  });
}
const hostPermissions = permissions(id);
const providerPermissions = permissions(provider);
let app;
let extension;
async function embed(context) {
  verifyMacosXray(context);
  const { appOutDir } = context;
  app = path.join(appOutDir, pkg.build.productName + '.app');
  const contents = path.join(app, 'Contents');
  const bin = path.join(contents, 'Resources/bin');
  extension = path.join(
    contents,
    'Library/SystemExtensions',
    provider + '.systemextension',
  );
  const ext = path.join(extension, 'Contents');
  fs.mkdirSync(path.join(ext, 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(ext, 'Resources'), { recursive: true });
  fs.copyFileSync(
    path.join(native, 'ultima-vpn.node'),
    path.join(bin, 'ultima-vpn.node'),
  );
  fs.copyFileSync(
    path.join(native, 'PacketTunnel'),
    path.join(ext, 'MacOS/PacketTunnel'),
  );
  fs.chmodSync(path.join(ext, 'MacOS/PacketTunnel'), 0o755);
  for (const file of ['geoip.dat', 'geosite.dat']) {
    fs.copyFileSync(path.join(bin, file), path.join(ext, 'Resources', file));
  }
  plist(path.join(ext, 'Info.plist'), {
    CFBundleExecutable: 'PacketTunnel',
    CFBundleIdentifier: provider,
    CFBundleName: 'UltimaVLESS Packet Tunnel',
    CFBundleDisplayName: 'UltimaVLESS VPN',
    CFBundlePackageType: 'SYSX',
    CFBundleInfoDictionaryVersion: '6.0',
    CFBundleShortVersionString: pkg.version,
    CFBundleVersion: pkg.version,
    LSMinimumSystemVersion: '13.0',
    NSSystemExtensionUsageDescription: usage,
    NetworkExtension: {
      NEMachServiceName: group + '.provider',
      NEProviderClasses: {
        'com.apple.networkextension.packet-tunnel': 'UVPacketTunnel',
      },
    },
  });
  if (smoke) return;
  fs.copyFileSync(providerProfile, path.join(ext, 'embedded.provisionprofile'));
  execFileSync(
    '/usr/bin/codesign',
    [
      '--force',
      '--timestamp',
      '--options',
      'runtime',
      '--sign',
      'Developer ID Application: ' + identity,
      '--entitlements',
      providerPermissions,
      extension,
    ],
    { stdio: 'inherit' },
  );
}
const identity = smoke ? null : process.env.UV_MAC_IDENTITY;
if (
  !smoke &&
  (!identity?.endsWith('(' + team + ')') ||
    identity.startsWith('Developer ID Application:'))
) {
  throw new Error(
    'Set UV_MAC_IDENTITY to the certificate name and team, without the Developer ID Application prefix',
  );
}
await build({
  targets: Platform.MAC.createTarget(['dir'], Arch[cpu]),
  publish: 'never',
  config: {
    // electron-builder already merges package.json. Reapplying its publish
    // array here would overwrite fields of the first provider.
    directories: { output },
    forceCodeSigning: !smoke,
    mac: {
      identity,
      minimumSystemVersion: '13.0',
      extendInfo: { NSSystemExtensionUsageDescription: usage },
      preAutoEntitlements: false,
      hardenedRuntime: true,
      signIgnore: ['\\.systemextension(/|$)'],
      entitlements: hostPermissions,
      provisioningProfile: hostProfile,
      notarize: false,
    },
    afterPack: embed,
  },
});
for (const file of [
  'Contents/Info.plist',
  'Contents/MacOS/PacketTunnel',
  'Contents/Resources/geoip.dat',
  'Contents/Resources/geosite.dat',
]) {
  fs.accessSync(path.join(extension, file));
}
for (const file of [
  path.join(app, 'Contents/Resources/bin/xray'),
  path.join(app, 'Contents/Resources/bin/ultima-vpn.node'),
  path.join(extension, 'Contents/MacOS/PacketTunnel'),
]) {
  execFileSync('/usr/bin/lipo', [
    file,
    '-verify_arch',
    cpu === 'x64' ? 'x86_64' : cpu,
  ]);
}
if (smoke) {
  console.log(
    'Verified unsigned app layout. No installation or VPN activation.',
  );
} else {
  for (const bundle of [extension, app]) {
    fs.accessSync(path.join(bundle, 'Contents/embedded.provisionprofile'));
    execFileSync(
      '/usr/bin/codesign',
      ['--verify', '--deep', '--strict', bundle],
      { stdio: 'inherit' },
    );
  }
  const archive = path.join(
    output,
    pkg.build.productName + '-' + pkg.version + '-vpn-' + cpu + '.zip',
  );
  const zip = () =>
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, archive]);
  zip();
  if (process.env.UV_NOTARY_PROFILE) {
    execFileSync(
      'xcrun',
      [
        'notarytool',
        'submit',
        archive,
        '--keychain-profile',
        process.env.UV_NOTARY_PROFILE,
        '--wait',
      ],
      { stdio: 'inherit' },
    );
    execFileSync('xcrun', ['stapler', 'staple', app], { stdio: 'inherit' });
    zip();
  } else
    console.warn(
      'Signed locally. Notarization is required before distribution.',
    );
  console.log(archive);
}
