import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { app } from 'electron';
import { logger } from './LoggerService';
import helper from '../../../native/linux/kill-switch.py?raw';
import {
  DesktopKillSwitch,
  GuardNotStarted,
  type RunGuard,
} from './DesktopKillSwitch';
import { findPkexecPath, isProcessRoot } from './PrivilegeService';
import { TUN_ADDRESS, TUN_INTERFACE_NAME } from './tunRoute/constants';

async function bounded<T>(pending: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Controller timeout')), ms);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function openController() {
  const python = ['/usr/bin/python3', '/bin/python3'].find((p) =>
    fs.existsSync(p),
  );
  if (!python) throw new Error('Python 3 unavailable');
  const root = isProcessRoot();
  const elevate = root ? null : findPkexecPath();
  if (!root && !elevate) throw new Error('PolicyKit unavailable');
  // The program is bundled into Electron's main process. No writable helper
  // path, shell, Python site packages or user-supplied command-line arguments.
  const args = ['-ISu', '-c', helper, TUN_INTERFACE_NAME, TUN_ADDRESS];
  const child = spawn(
    elevate ?? python,
    elevate ? ['--disable-internal-agent', python, ...args] : args,
    {
      cwd: '/',
      env: root
        ? {
            PATH: '/usr/sbin:/usr/bin:/sbin:/bin',
            SUDO_UID: /^\d+$/.test(process.env.SUDO_UID ?? '')
              ? process.env.SUDO_UID
              : undefined,
          }
        : undefined,
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const reader = createInterface({ input: child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
  });
  child.on('error', (error: NodeJS.ErrnoException) => {
    logger.warn('LinuxKillSwitch', 'Controller failed to start', {
      code: error.code,
    });
    reader.close();
  });
  child.stdin.on('error', () => reader.close());
  async function read(timeout = 45000) {
    const next = await bounded(lines.next(), timeout);
    if (next.done) throw new Error('Kill Switch controller exited');
    if (/^error:[A-Za-z0-9_]+:-?\d+$/.test(next.value)) {
      logger.warn('LinuxKillSwitch', 'Controller operation failed', {
        reason: next.value,
      });
      return 'error';
    }
    return next.value;
  }
  async function close() {
    child.stdin.end();
    try {
      await bounded(closed, 18000);
    } catch {
      // A PolicyKit child may be owned by root. Close both pipes and never
      // reuse this controller after a timeout. Its flock excludes late writes.
      logger.warn('LinuxKillSwitch', 'Controller shutdown timed out');
      reader.close();
      child.stdout.destroy();
      child.stdin.destroy();
      child.kill('SIGTERM');
      child.unref();
    }
  }
  try {
    if ((await read(120000)) !== 'ready')
      throw new Error('Authorization failed');
  } catch (error) {
    logger.warn('LinuxKillSwitch', 'Controller startup failed', {
      reason: error instanceof Error ? error.message : 'unknown',
    });
    await close();
    throw error;
  }
  return {
    close,
    async request(fields: string[]) {
      child.stdin.write(JSON.stringify(fields) + '\n');
      return read();
    },
  };
}

export function linuxCommands(open = openController): RunGuard {
  let controller: Awaited<ReturnType<typeof open>> | undefined;
  let queue = Promise.resolve();
  const execute: RunGuard = async (command, ...args) => {
    // Recovery must not trigger an unsolicited authentication dialog. A
    // marker without a live helper only warrants "possibly blocked".
    if (!controller && command === 'status') return 'unknown';
    const op = command === 'request-unlock' ? 'unlock' : command;
    if (!controller && op !== 'lock' && op !== 'unlock')
      throw new Error('Kill Switch controller unavailable');
    if (!controller) {
      try {
        controller = await open();
      } catch {
        throw new GuardNotStarted();
      }
    }
    let result: string;
    try {
      result = await controller.request([op, ...args]);
    } catch (error) {
      logger.warn('LinuxKillSwitch', 'Controller request failed', {
        op,
        reason: error instanceof Error ? error.message : 'unknown',
      });
      await controller.close();
      controller = undefined;
      throw error;
    }
    if (
      result === 'error' ||
      (op !== 'resolve' && op !== 'status' && result !== 'ok')
    )
      throw new Error('Kill Switch operation failed');
    if (op === 'unlock' || (op === 'status' && result === 'off')) {
      await controller.close();
      controller = undefined;
    }
    return result;
  };
  return (...fields) => {
    const result = queue.then(() => execute(...fields));
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

export function createLinuxKillSwitch() {
  return new DesktopKillSwitch(
    () => path.join(app.getPath('userData'), 'nft-session'),
    linuxCommands(),
    async () => true,
    'Linux',
    () => {
      try {
        return fs
          .readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')
          .trim();
      } catch {
        return undefined;
      }
    },
  );
}
