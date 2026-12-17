import { execFileSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const tools = process.env['ProgramFiles(x86)'];
  const windows = process.env.SystemRoot;
  if (
    !tools ||
    !windows ||
    !path.isAbsolute(tools) ||
    !path.isAbsolute(windows)
  )
    throw new Error(
      'Expected absolute ProgramFiles(x86) and SystemRoot paths.',
    );
  fs.mkdirSync(path.join(cwd, 'resources/bin'), { recursive: true });
  fs.mkdirSync(path.join(cwd, 'build/native'), { recursive: true });
  const vswhere = path.join(
    tools,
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
      '" >nul && cl /nologo /std:c++17 /EHsc /O2 /MT /guard:cf /W4 /WX /utf-8 /DUNICODE /D_UNICODE',
    '/Fo:build\\native\\ultima-wfp.obj /Fe:' + output,
    'native\\windows\\kill-switch.cpp',
    'fwpuclnt.lib iphlpapi.lib ws2_32.lib shell32.lib dnsapi.lib winhttp.lib ole32.lib ntdll.lib advapi32.lib',
    '/link /DYNAMICBASE /NXCOMPAT /HIGHENTROPYVA /GUARD:CF /DEPENDENTLOADFLAG:0x800',
  ].join(' ');
  try {
    execFileSync(
      path.join(windows, 'System32/cmd.exe'),
      ['/d', '/s', '/c', '"' + build + '"'],
      { cwd, stdio: 'inherit', windowsVerbatimArguments: true },
    );
  } finally {
    fs.rmSync(path.join(cwd, 'build/native/ultima-wfp.obj'), { force: true });
  }
  execFileSync(path.resolve(cwd, output), ['self-test'], {
    stdio: 'inherit',
    windowsHide: true,
  });
  console.log('Windows Kill Switch compiled and offline self-test passed.');
}
