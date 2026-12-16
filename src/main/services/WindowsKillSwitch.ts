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

async function runNative(
  signal: AbortSignal,
  [command, ...args]: Parameters<RunGuard>,
): Promise<string> {
  signal.throwIfAborted();
  // Native UAC approvals expire after 90 s inside the WFP transaction.
  // Leave time for the elevated child to finish before ending the launcher.
  const exe = path.join(getBinResourcesPath(), 'ultima-wfp.exe');
  try {
    const { stdout } = await invoke(exe, [command, ...args], {
      signal,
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
}

function unlockNativeSync(): void {
  // Windows may terminate Electron immediately after session-end returns.
  // A protected TUN already runs elevated. Never prompt for UAC here.
  execFileSync(path.join(getBinResourcesPath(), 'ultima-wfp.exe'), ['unlock'], {
    windowsHide: true,
    timeout: 2000,
    stdio: 'ignore',
  });
}

export class WindowsKillSwitch extends DesktopKillSwitch {
  private readonly nativeCommands: AbortController;
  private readonly unlockApproval: { pending: boolean };

  get isUnlockApprovalPending(): boolean {
    return this.unlockApproval.pending;
  }

  constructor(
    marker = () => path.join(app.getPath('userData'), 'wfp-session'),
    run?: RunGuard,
    elevated = () => isElevatedOnWindows(),
  ) {
    const nativeCommands = new AbortController();
    const unlockApproval = { pending: false };
    super(
      marker,
      async (...args) => {
        const needsApproval = args[0] === 'request-unlock';
        if (needsApproval) unlockApproval.pending = true;
        try {
          return await (run ? run(...args) : runNative(nativeCommands.signal, args));
        } finally {
          if (needsApproval) unlockApproval.pending = false;
        }
      },
      elevated,
      'Windows',
      run ? undefined : windowsBootId,
    );
    this.nativeCommands = nativeCommands;
    this.unlockApproval = unlockApproval;
  }

  /** Terminal path only. Normal disconnects wait for the serialized queue. */
  unlockOnExitSync(): void {
    // A pending attach could otherwise reinstall the block after unlock.
    // Cancelling a lookup also closes its temporary WFP session.
    this.nativeCommands.abort();
    if (!this.status) return;
    this.invalidate();
    unlockNativeSync();
    this.forget();
  }
}
