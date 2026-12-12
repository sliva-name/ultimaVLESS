import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { app } from 'electron';
import { getBinResourcesPath } from '@/main/utils/runtimePaths';
import { isElevatedOnWindows } from './PrivilegeService';
import { DesktopKillSwitch, type RunGuard } from './DesktopKillSwitch';

const invoke = promisify(execFile);
const runNative: RunGuard = async (command, ...args) => {
  // Wait for process exit even on timeout. A late unlock must never race a
  // new connection. UAC stays serialized on the session queue until answered.
  const exe = path.join(getBinResourcesPath(), 'ultima-wfp.exe');
  const { stdout } = await invoke(exe, [command, ...args], {
    windowsHide: true,
    timeout: command === 'request-unlock' ? 0 : 15000,
    maxBuffer: 4096,
  });
  return stdout.trim();
};

export class WindowsKillSwitch extends DesktopKillSwitch {
  constructor(
    marker = () => path.join(app.getPath('userData'), 'wfp-session'),
    run: RunGuard = runNative,
    elevated = () => isElevatedOnWindows(),
  ) {
    super(marker, run, elevated, 'Windows');
  }
}
