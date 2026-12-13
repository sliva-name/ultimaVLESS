import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { app } from 'electron';
import { getBinResourcesPath } from '@/main/utils/runtimePaths';
import { isElevatedOnWindows } from './PrivilegeService';
import {
  DesktopKillSwitch,
  GuardNotStarted,
  type RunGuard,
} from './DesktopKillSwitch';

const invoke = promisify(execFile);
// Use an exact boot GUID. Wall-clock time minus uptime changes on clock
// adjustments and must never be used to discard a live policy marker.
function windowsBootId() {
  if (process.platform !== 'win32') return undefined;
  try {
    const id = execFileSync(
      path.join(getBinResourcesPath(), 'ultima-wfp.exe'),
      ['boot-id'],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    )
      .trim()
      .toLowerCase();
    if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) return id;
  } catch {
    // An unsupported OS or missing helper is never evidence of a reboot.
  }
  return undefined;
}

const runNative: RunGuard = async (command, ...args) => {
  // Native UAC approvals expire after 90 s inside the WFP transaction.
  // Leave time for the elevated child to finish before ending the launcher.
  const exe = path.join(getBinResourcesPath(), 'ultima-wfp.exe');
  try {
    const { stdout } = await invoke(exe, [command, ...args], {
      windowsHide: true,
      timeout:
        command === 'request-unlock'
          ? 120000
          : command === 'attach'
            ? 45000
            : command === 'resolve'
              ? 15000
              : 25000,
      maxBuffer: 4096,
    });
    return stdout.trim();
  } catch (error) {
    const { code, syscall } = error as NodeJS.ErrnoException;
    if (
      syscall?.startsWith('spawn ') &&
      (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM')
    ) {
      throw new GuardNotStarted('Windows firewall helper could not start', {
        cause: error,
      });
    }
    throw error;
  }
};

export class WindowsKillSwitch extends DesktopKillSwitch {
  constructor(
    marker = () => path.join(app.getPath('userData'), 'wfp-session'),
    run: RunGuard = runNative,
    elevated = () => isElevatedOnWindows(),
  ) {
    super(
      marker,
      run,
      elevated,
      'Windows',
      run === runNative ? windowsBootId : undefined,
    );
  }
}
