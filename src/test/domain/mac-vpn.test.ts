import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MacVpnSession, packetConfig } from '@/main/services/macVpn';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import { createPlatformTunAdapter } from '@/main/services/tunRoute/platformAdapter';
import { createTunNetworkRuntime } from '@/main/domain/connection/NetworkModeRuntime';
import { DEFAULT_PERFORMANCE_SETTINGS } from '@/shared/types';
import { makeServer } from '@/test/factories';

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

const server = makeServer({
  address: '192.0.2.1',
  port: 443,
  uuid: 'd210be0d-a4e7-459f-8121-9ae011f38891',
  security: 'tls',
  sni: 'vpn.example',
  protocol: 'vless',
});
const config = (killSwitch = true) =>
  XrayConfigCompiler.compile(server, {
    connectionMode: 'tun',
    logPath: 'unused.log',
    killSwitch,
    performanceSettings: {
      ...DEFAULT_PERFORMANCE_SETTINGS,
      bypassDomains: ['bypass.example'],
    },
  });
function setup() {
  vi.useFakeTimers();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultima-mac-'));
  dirs.push(dir);
  const marker = () => path.join(dir, 'marker');
  const provider: {
    state: 'running' | 'parked' | 'off';
    strict: boolean;
    fail: boolean;
  } = { state: 'off', strict: true, fail: false };
  const request = vi.fn(async (r: Record<string, unknown>) => {
    switch (r.op) {
      case 'ensure':
        provider.strict = r.strict === true;
        provider.state = 'parked';
        break;
      case 'replace':
        if (provider.fail) throw new Error('Unreachable');
        provider.state = 'running';
        break;
      case 'park':
        provider.state = 'parked';
        break;
      case 'release':
        provider.state = 'off';
        break;
    }
    return {
      state: provider.state,
      strict: provider.strict,
      ip: '2001:db8::1',
      uploadBytes: 13,
      downloadBytes: 26,
    };
  });
  const session = new MacVpnSession(request, marker);
  const onLoss = vi.fn();
  session.configure(() => 1350, onLoss);
  const ops = () => request.mock.calls.map(([r]) => r.op);
  return {
    session,
    guard: session.guard,
    request,
    marker,
    provider,
    onLoss,
    ops,
  };
}
describe('macOS packet provider', () => {
  it('requires an entitled host and matching embedded provider', () => {
    expect(createPlatformTunAdapter('darwin', false).isSupported()).toBe(false);
    expect(createPlatformTunAdapter('darwin', true).getRouteMode()).toBe(
      'macos-network-extension',
    );
  });

  it('keeps only the packet inlet, tunnel DNS and counters inside the extension', () => {
    const source = config();
    const packet = packetConfig(source, true);
    expect(packet.inbounds).toEqual([
      expect.objectContaining({
        protocol: 'tun',
        settings: { name: 'utun', mtu: expect.any(Number) },
      }),
    ]);
    expect(packet.api).toBeUndefined();
    expect(packet.log).toBeUndefined();
    expect(packet.policy).toMatchObject({
      system: { statsOutboundUplink: true, statsOutboundDownlink: true },
    });
    expect(packet.outbounds?.find((o) => o.tag === 'direct')?.protocol).toBe(
      'blackhole',
    );
    expect(packet.outbounds?.some((o) => o.protocol === 'freedom')).toBe(false);
    expect(packet.routing?.rules).toContainEqual(
      expect.objectContaining({ port: '53', outboundTag: 'dns-out' }),
    );
    expect(JSON.stringify(packet)).not.toContain('bypass.example');
    expect(
      packetConfig(config(false), false).outbounds?.find(
        (o) => o.tag === 'direct',
      )?.protocol,
    ).toBe('freedom');
    expect(() => packetConfig({ ...source, inbounds: [] }, true)).toThrow();
  });

  it('parks before DNS and keeps the same policy across failure and retry', async () => {
    const { guard, session, request, provider, ops, marker } = setup();
    const via = makeServer({
      address: 'vpn.example',
      port: 7443,
      security: 'tls',
    });
    const prepareRoutingPlan = vi.fn();
    const runtime = createTunNetworkRuntime(
      { prepareRoutingPlan },
      { getPerformanceSettings: () => DEFAULT_PERFORMANCE_SETTINGS },
      'darwin',
      guard,
      () => via,
    );
    await guard.lock();
    expect(request).toHaveBeenCalledWith({
      op: 'ensure',
      strict: true,
      mtu: 1350,
    });
    const prepared = await runtime.prepare({
      mode: 'tun',
      protectTun: true,
      server,
      ports: { http: 10809, socks: 10808, api: 10810 },
    });
    expect(prepareRoutingPlan).not.toHaveBeenCalled();
    expect(prepared.xrayOptions.guardedVia?.address).toBe('2001:db8::1');
    const chain = XrayConfigCompiler.compile(server, {
      connectionMode: 'tun',
      logPath: 'unused',
      via: prepared.xrayOptions.guardedVia!,
      killSwitch: true,
    });
    await session.start(chain, true);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        op: 'replace',
        strict: true,
        endpoint: '[2001:db8::1]:7443',
      }),
    );
    await runtime.activate(prepared);
    expect(ops()).toEqual(['ensure', 'resolve', 'replace', 'status']);
    await expect(
      session.probe({ timeoutMs: 1000, attempts: 1, gapMs: 0 }),
    ).resolves.toBe(true);
    await expect(session.counters()).resolves.toEqual({
      uploadBytes: 13,
      downloadBytes: 26,
    });
    await session.stop();
    expect(provider.state).toBe('parked');
    await expect(session.start(config(), true)).rejects.toThrow(/locked/);
    await guard.lock();
    await guard.authorize('allow', server);
    provider.fail = true;
    await expect(session.start(config(), true)).rejects.toThrow(/Unreachable/);
    expect(guard.status).toBe('active');
    expect(provider.state).toBe('parked');
    await expect(session.start(config(false), false)).rejects.toThrow(
      /release/,
    );
    expect(ops()).not.toContain('release');
    expect(fs.existsSync(marker())).toBe(true);
    provider.fail = false;
    await guard.lock();
    await guard.authorize('allow', server);
    await session.start(config(), true);
    await guard.authorize('attach', server);
    await session.stop();
    await guard.unlock();
    expect(ops().slice(-2)).toEqual(['park', 'release']);
    expect(fs.existsSync(marker())).toBe(false);
  });

  it('rejects a stale endpoint and ignores a probe from the previous transport', async () => {
    const { guard, session, request, ops } = setup();
    await guard.lock();
    await guard.authorize('allow', server);
    await session.start(config(), true);
    await expect(
      guard.authorize('attach', { address: server.address, port: 8443 }),
    ).rejects.toThrow(/authorize/);
    request.mockRejectedValueOnce(new Error('Probe timeout'));
    const probe = session.probe({ timeoutMs: 500, attempts: 2, gapMs: 200 });
    await vi.advanceTimersByTimeAsync(1);
    await session.stop();
    await vi.advanceTimersByTimeAsync(200);
    await expect(probe).resolves.toBe(false);
    expect(ops().filter((op) => op === 'probe')).toHaveLength(1);
    await guard.unlock();
  });

  it('returns on abort without waiting for a native probe reply', async () => {
    const { guard, session, request, ops } = setup();
    await guard.lock();
    await guard.authorize('allow', server);
    await session.start(config(), true);
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof request>>>();
    request.mockReturnValueOnce(pending.promise);
    const abort = new AbortController();
    const probe = session.probe({
      timeoutMs: 500,
      attempts: 2,
      gapMs: 200,
      signal: abort.signal,
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(ops().at(-1)).toBe('probe');
    abort.abort();
    await expect(probe).resolves.toBe(false);
    await session.stop();
    await guard.unlock();
    pending.reject(new Error('Late provider reply'));
  });

  it('never promotes an unprotected provider to active', async () => {
    const { guard, request, provider } = setup();
    provider.state = 'parked';
    provider.strict = false;
    request.mockResolvedValueOnce({
      ...provider,
      ip: '',
      uploadBytes: 0,
      downloadBytes: 0,
    });
    await expect(guard.lock()).rejects.toThrow(/policy mismatch/);
    expect(guard.status).toBe('recovery');
  });

  it('recovers a previous host session without keeping its old transport', async () => {
    const { guard, provider, ops, marker } = setup();
    fs.writeFileSync(marker(), '1');
    provider.state = 'running';
    await guard.recover();
    expect(ops()).toEqual(['status', 'park']);
    expect(guard.status).toBe('active');
    await guard.unlock();
  });

  it('withdraws the active status if macOS stops the extension', async () => {
    const { guard, provider, session, onLoss } = setup();
    await guard.lock();
    await guard.authorize('allow', server);
    await session.start(config(), true);
    provider.state = 'off';
    await vi.advanceTimersByTimeAsync(2500);
    expect(onLoss).toHaveBeenCalledOnce();
    expect(session.active).toBe(false);
    expect(guard.status).toBe('recovery');
    await guard.unlock();
    expect(guard.status).toBeUndefined();
  });

  it('releases ordinary TUN on disconnect or failed startup', async () => {
    const { session, provider, ops, guard } = setup();
    await session.start(config(false), false);
    await session.stop();
    expect(ops()).toEqual(['ensure', 'replace', 'release']);
    provider.fail = true;
    await expect(session.start(config(false), false)).rejects.toThrow();
    expect(provider.state).toBe('off');
    expect(guard.status).toBeUndefined();
  });
});
