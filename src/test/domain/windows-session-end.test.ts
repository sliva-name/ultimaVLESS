import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerWindowsSessionEnd } from '@/main/runtime/windowsSessionEnd';
import { WindowsKillSwitch } from '@/main/services/WindowsKillSwitch';
import { appLifecycle } from '@/main/runtime/appLifecycle';
import { configService } from '@/main/services/ConfigService';
import { xrayService } from '@/main/services/XrayService';
import { logger } from '@/main/services/LoggerService';

const runHelper = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
  execFile: runHelper,
}));
vi.mock('@/main/services/killSwitch', () => ({
  get desktopKillSwitch() {
    return guard;
  },
}));
vi.mock('@/main/services/XrayService', () => ({
  xrayService: { stopTunOnExitSync: vi.fn() },
}));
vi.mock('@/main/services/ConfigService', () => ({
  configService: {
    peekPendingTunReconnect: () => 'pending',
    clearPendingTunReconnect: vi.fn(),
  },
}));
vi.mock('@/main/services/LoggerService', () => ({
  logger: { error: vi.fn() },
}));

let guard: WindowsKillSwitch;
let dir: string;
let marker: string;
let window: EventEmitter;

beforeEach(() => {
  vi.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultima-exit-'));
  marker = path.join(dir, 'wfp-session');
  guard = new WindowsKillSwitch(
    () => marker,
    async () => '',
  );
  window = new EventEmitter();
  registerWindowsSessionEnd(window as unknown as BrowserWindow);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Windows session end', () => {
  it.each(['shutdown', 'logoff'])(
    'stops TUN then removes the block synchronously on %s',
    async (reason) => {
      await guard.lock();
      window.emit('query-session-end', { reasons: [reason] });
      expect(xrayService.stopTunOnExitSync).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();

      window.emit('session-end', { reasons: [reason] });
      expect(xrayService.stopTunOnExitSync).toHaveBeenCalledBefore(
        vi.mocked(execFileSync),
      );
      expect(execFileSync).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/ultima-wfp\.exe$/),
        ['unlock'],
        expect.objectContaining({ windowsHide: true, timeout: 2000 }),
      );
      expect(fs.existsSync(marker)).toBe(false);
      expect(guard.status).toBeUndefined();
      expect(configService.clearPendingTunReconnect).toHaveBeenCalledOnce();
    },
  );

  it('does not touch WFP without a marker', () => {
    window.emit('session-end', { reasons: ['shutdown'] });
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it('reports pending UAC approval until the asynchronous unlock completes', async () => {
    const { isUnlockApprovalPending } = registerWindowsSessionEnd(
      new EventEmitter() as unknown as BrowserWindow,
    );
    const started = Promise.withResolvers<void>();
    const approved = Promise.withResolvers<string>();
    guard = new WindowsKillSwitch(() => marker, async (command) => {
      if (command !== 'request-unlock') return 'ok';
      started.resolve();
      return approved.promise;
    }, async () => false);
    await guard.lock();
    expect(isUnlockApprovalPending()).toBe(false);
    const unlocked = guard.unlock();
    await started.promise;
    expect(isUnlockApprovalPending()).toBe(true);
    approved.resolve('ok');
    await unlocked;
    expect(isUnlockApprovalPending()).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('cancels a stalled helper before the final unlock on quit timeout', async () => {
    const { stopTunSync: stopOnTimeout } = registerWindowsSessionEnd(
      new EventEmitter() as unknown as BrowserWindow,
    );
    guard = new WindowsKillSwitch(() => marker);
    const events: string[] = [];
    const started = Promise.withResolvers<void>();
    runHelper.mockImplementationOnce((_exe, _args, { signal }, done) => {
      signal.addEventListener('abort', () => {
        events.push('aborted');
        done(new Error('aborted'));
      });
      started.resolve();
    });
    const pending = guard.lock();
    await started.promise;
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      events.push('unlock');
      return Buffer.alloc(0);
    });
    stopOnTimeout();
    await expect(pending).rejects.toThrow('Kill Switch');
    expect(events).toEqual(['aborted', 'unlock']);
    expect(fs.existsSync(marker)).toBe(false);
    expect(guard.status).toBeUndefined();
  });

  it('retains the recovery marker when the helper fails', async () => {
    await guard.lock();
    vi.mocked(execFileSync).mockImplementationOnce(() => {
      throw new Error('timeout');
    });
    window.emit('session-end', { reasons: ['shutdown'] });
    expect(logger.error).toHaveBeenCalled();
    expect(guard.status).toBe('recovery');
    expect(fs.existsSync(marker)).toBe(true);
  });

  it.each(['elevated-relaunch', 'update'] as const)(
    'leaves the replacement alone during %s',
    async (reason) => {
      await guard.lock();
      vi.spyOn(appLifecycle, 'quitReason', 'get').mockReturnValue(reason);
      window.emit('session-end', { reasons: ['shutdown'] });
      expect(xrayService.stopTunOnExitSync).not.toHaveBeenCalled();
      expect(execFileSync).not.toHaveBeenCalled();
      expect(configService.clearPendingTunReconnect).not.toHaveBeenCalled();
    },
  );

  it('keeps the guard during a Restart Manager file replacement', async () => {
    await guard.lock();
    window.emit('session-end', { reasons: ['close-app'] });
    expect(execFileSync).not.toHaveBeenCalled();
  });
});
