import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopKillSwitch } from '@/main/services/DesktopKillSwitch';
import { linuxCommands } from '@/main/services/LinuxKillSwitch';
import { hasLinuxUplink } from '@/main/services/tunRoute/linuxUplink';
import { createTunNetworkRuntime } from '@/main/domain/connection/NetworkModeRuntime';
import { DEFAULT_PERFORMANCE_SETTINGS } from '@/shared/types';
import { makeServer } from '@/test/factories';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultima-linux-'));
  dirs.push(dir);
  const marker = () => path.join(dir, 'marker');
  const request = vi.fn(async ([op]: string[]) => {
    if (op === 'status') return 'active';
    if (op === 'resolve') return '203.0.113.1';
    return 'ok';
  });
  const close = vi.fn(async () => undefined);
  const open = vi.fn(async () => ({ request, close }));
  const create = (boot = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') =>
    new DesktopKillSwitch(
      marker,
      linuxCommands(open),
      async () => true,
      'Linux',
      () => boot,
    );
  return { create, guard: create(), open, request, close, marker };
}

describe('Linux Kill Switch', () => {
  it('pins the first hop and keeps Linux split default routes without invoking Windows routing', async () => {
    const { guard, open, request, close } = setup();
    const prepareRoutingPlan = vi.fn();
    const via = makeServer({ address: 'vpn.example', sni: '', port: 7443 });
    const runtime = createTunNetworkRuntime(
      { prepareRoutingPlan },
      { getPerformanceSettings: () => DEFAULT_PERFORMANCE_SETTINGS },
      'linux',
      guard,
      () => via,
    );
    await guard.lock();
    const server = makeServer({ address: 'second.example' });
    const prepared = await runtime.prepare({
      mode: 'tun',
      protectTun: true,
      server,
      ports: { http: 10809, socks: 10808, api: 10810 },
    });
    expect(prepareRoutingPlan).not.toHaveBeenCalled();
    expect(prepared.server).toBe(server);
    expect(prepared.xrayOptions).toMatchObject({
      tunSplitDefaultRoute: true,
      blockDnsLeaks: false,
      guardedVia: { address: '203.0.113.1', sni: 'vpn.example' },
    });
    await runtime.activate(prepared);
    await guard.lock();
    await guard.unlock();
    expect(open).toHaveBeenCalledOnce();
    expect(request.mock.calls.map(([args]) => args)).toEqual([
      ['lock'],
      ['resolve', 'vpn.example', '1.1.1.1'],
      ['allow', '203.0.113.1', '7443'],
      ['attach', '203.0.113.1', '7443'],
      ['lock'],
      ['unlock'],
    ]);
    expect(close).toHaveBeenCalledOnce();
  });
  it('distinguishes declined authorization from an interrupted transaction', async () => {
    const { guard, open, request, marker } = setup();
    open.mockRejectedValueOnce(new Error('cancelled'));
    await expect(guard.lock()).rejects.toThrow('nftables');
    expect(fs.existsSync(marker())).toBe(false);
    request.mockRejectedValueOnce(new Error('closed'));
    await expect(guard.lock()).rejects.toThrow('nftables');
    expect(guard.status).toBe('recovery');
    expect(fs.existsSync(marker())).toBe(true);
    await guard.unlock();
    expect(guard.status).toBeUndefined();
  });
  it('does not request privileges on startup or release a block after a failed unlock', async () => {
    const { guard, create, open, request } = setup();
    await guard.lock();
    const restarted = create();
    await restarted.recover();
    expect(restarted.status).toBe('recovery');
    expect(open).toHaveBeenCalledOnce();
    request.mockResolvedValueOnce('error');
    await expect(restarted.unlock()).rejects.toThrow('Linux');
    expect(restarted.status).toBe('recovery');
    expect(
      create('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb').status,
    ).toBeUndefined();
  });
  it('rejects a protected macOS session before granting any exceptions', async () => {
    const { guard, open } = setup();
    const runtime = createTunNetworkRuntime(
      { prepareRoutingPlan: vi.fn() },
      { getPerformanceSettings: () => DEFAULT_PERFORMANCE_SETTINGS },
      'darwin',
      guard,
      () => undefined,
    );
    await expect(
      runtime.prepare({
        mode: 'tun',
        server: makeServer(),
        protectTun: true,
        ports: { http: 10809, socks: 10808, api: 10810 },
      }),
    ).rejects.toThrow('unavailable');
    expect(open).not.toHaveBeenCalled();
  });
  it('requires an active non-TUN default route even when a bridge has an address', async () => {
    const info = {
      family: 'IPv4',
      address: '192.0.2.1',
      internal: false,
    } as os.NetworkInterfaceInfo;
    const interfaces = { docker0: [info], ultima0: [info], eth0: [info] };
    const run = vi.fn(async () => ({ code: 0, stderr: '', stdout: '[]' }));
    expect(await hasLinuxUplink(interfaces, run)).toBe(false);
    const routes = [
      { dst: 'default', dev: 'ultima0', flags: [] },
      { dst: 'default', dev: 'eth0', flags: ['linkdown'] },
    ];
    run.mockImplementation(async () => ({
      code: 0,
      stderr: '',
      stdout: JSON.stringify(routes),
    }));
    expect(await hasLinuxUplink(interfaces, run)).toBe(false);
    routes[1].flags = [];
    expect(await hasLinuxUplink(interfaces, run)).toBe(true);
  });
});
