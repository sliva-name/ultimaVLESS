import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WindowsKillSwitch } from '@/main/services/WindowsKillSwitch';

const native = vi.hoisted(() => ({ spawn: vi.fn(), exec: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: native.exec,
  execFileSync: () => '',
  spawn: native.spawn,
}));

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
  vi.clearAllMocks();
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultima-lease-'));
  dirs.push(dir);
  const guard = new WindowsKillSwitch(() => path.join(dir, 'marker'));
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
  native.exec.mockImplementation((_file, args, _opts, done) =>
    done(null, { stdout: args[0] === 'status' ? 'active' : '' }),
  );
  native.spawn.mockReturnValue(child);
  return { guard, child };
}

const endpoint = { address: '203.0.113.1', port: 443 };

describe('Windows split helper lifetime', () => {
  it('waits for the helper and revokes its lease before relocking', async () => {
    const { guard, child } = setup();
    await guard.lock();
    await guard.authorize('allow', endpoint);
    expect(native.spawn).not.toHaveBeenCalled();
    const attach = guard.authorize('attach', endpoint, 1234);
    await vi.waitFor(() =>
      expect(native.spawn).toHaveBeenCalledWith(
        expect.stringContaining('ultima-wfp.exe'),
        ['split', String(process.pid), '1234'],
        expect.objectContaining({ windowsHide: true }),
      ),
    );
    child.stdout.write('rea');
    child.stdout.write('dy\r\n');
    await attach;
    expect(child.kill).not.toHaveBeenCalled();
    await guard.lock();
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(child.kill.mock.invocationCallOrder[0]).toBeLessThan(
      native.exec.mock.invocationCallOrder.at(-1)!,
    );
  });

  it('rejects a helper that exits before committing permissions', async () => {
    const { guard, child } = setup();
    await guard.lock();
    const attach = guard.authorize('attach', endpoint, 1234);
    await vi.waitFor(() => expect(native.spawn).toHaveBeenCalled());
    child.stdout.end();
    await expect(attach).rejects.toThrow('Kill Switch');
    expect(guard.status).toBe('active');
  });
});
