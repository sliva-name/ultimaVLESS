import type { BrowserWindow } from 'electron';
import { configService } from '../services/ConfigService';
import { desktopKillSwitch } from '../services/killSwitch';
import { WindowsKillSwitch } from '../services/WindowsKillSwitch';
import { xrayService } from '../services/XrayService';
import { logger } from '../services/LoggerService';
import { appLifecycle } from './appLifecycle';

export function registerWindowsSessionEnd(window: BrowserWindow): {
  stopTunSync: () => void;
  isUnlockApprovalPending: () => boolean;
} {
  function stopTunSync(): void {
    const reason = appLifecycle.quitReason;
    if (reason !== null && reason !== 'user') return;
    try {
      xrayService.stopTunOnExitSync();
    } catch (error) {
      logger.error('Main', 'Failed to stop TUN on exit', error);
    }
    try {
      if (desktopKillSwitch instanceof WindowsKillSwitch) {
        desktopKillSwitch.unlockOnExitSync();
      }
    } catch (error) {
      logger.error(
        'Main',
        'Failed to release Windows Kill Switch on exit',
        error,
      );
    }
    try {
      if (configService.peekPendingTunReconnect()) {
        configService.clearPendingTunReconnect();
      }
    } catch (error) {
      logger.error(
        'Main',
        'Failed to clear pending TUN reconnect on exit',
        error,
      );
    }
  }

  // query-session-end can still be cancelled. Windows skips before-quit
  // and Electron can terminate as soon as the session-end listener returns.
  window.once('session-end', ({ reasons }) => {
    // Restart Manager also uses this event when replacing application files.
    if (reasons.includes('close-app')) return;
    stopTunSync();
  });
  return {
    stopTunSync,
    isUnlockApprovalPending: () =>
      desktopKillSwitch instanceof WindowsKillSwitch &&
      desktopKillSwitch.isUnlockApprovalPending,
  };
}
