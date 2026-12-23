const childProcess = require('node:child_process');
const path = require('node:path');
const { Arch } = require('electron-builder');

// Check the copied file before signing. Missing extraResources can otherwise
// produce a successful package with no runnable core.
module.exports = ({ electronPlatformName, arch, appOutDir, packager }) => {
  if (electronPlatformName !== 'darwin') return;
  const name = packager.appInfo.productFilename;
  const binary = path.join(
    appOutDir,
    name + '.app',
    'Contents',
    'Resources',
    'bin',
    'xray',
  );
  const cpu = { [Arch.x64]: 'x86_64', [Arch.arm64]: 'arm64' }[arch];
  if (!cpu) throw new Error('Unsupported macOS target architecture');
  childProcess.execFileSync('/usr/bin/lipo', [binary, '-verify_arch', cpu], {
    stdio: 'inherit',
  });
};
