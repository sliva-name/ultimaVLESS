import { execFileSync } from 'node:child_process';
import path from 'node:path';

if (process.platform === 'win32') {
  const vswhere = path.join(
    process.env['ProgramFiles(x86)'],
    'Microsoft Visual Studio/Installer/vswhere.exe',
  );
  const vs = execFileSync(
    vswhere,
    [
      '-latest',
      '-products',
      '*',
      '-requires',
      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-property',
      'installationPath',
      '-utf8',
    ],
    { encoding: 'utf8' },
  ).trim();
  if (!vs)
    throw new Error(
      'Install Visual Studio C++ Build Tools and the Windows SDK.',
    );
  const vcvars = path.join(vs, 'VC/Auxiliary/Build/vcvars64.bat');
  const output = 'resources\\bin\\ultima-wfp.exe';
  const build = [
    'call "' +
      vcvars +
      '" >nul && cl /nologo /std:c++17 /EHsc /O2 /MT /W4 /WX /utf-8 /DUNICODE /D_UNICODE',
    '/Fo:resources\\bin\\ultima-wfp.obj /Fe:' + output,
    'native\\windows\\kill-switch.cpp',
    'fwpuclnt.lib iphlpapi.lib ws2_32.lib shell32.lib dnsapi.lib winhttp.lib',
    '/link /DYNAMICBASE /NXCOMPAT',
  ].join(' ');
  execFileSync(
    path.join(process.env.SystemRoot, 'System32/cmd.exe'),
    ['/d', '/s', '/c', '"' + build + '"'],
    { stdio: 'inherit', windowsVerbatimArguments: true },
  );
  execFileSync(path.resolve(output), ['self-test'], {
    stdio: 'inherit',
    windowsHide: true,
  });
  console.log('Windows Kill Switch compiled and offline self-test passed.');
}
