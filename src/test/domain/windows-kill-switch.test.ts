import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { XrayStartOptions } from '@/main/services/XrayService';
import { WindowsKillSwitch } from '@/main/services/WindowsKillSwitch';
import { createConnectionRuntime } from '@/main/domain/connection/ConnectionRuntime';
import {
  createTunNetworkRuntime,
  createProxyNetworkRuntime,
} from '@/main/domain/connection/NetworkModeRuntime';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import { DEFAULT_PERFORMANCE_SETTINGS } from '@/shared/types';
import { parseJsonConfigs } from '@/main/services/subscription/jsonParsing';
import { makeServer } from '@/test/factories';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

function setup(exceptions = false, empty = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ultima-guard-'));
  dirs.push(dir);
  const marker = () => path.join(dir, 'marker');
  const log: string[] = [];
  const run = vi.fn(async (command: string, ...args: string[]) => {
    log.push([command, ...args].join(' '));
    if (command === 'resolve') return '203.0.113.8';
    if (command === 'status') return 'active';
    return '';
  });
  const guard = new WindowsKillSwitch(marker, run, async () => true);
  const prepareRoutingPlan = vi.fn(async () => ({
    defaultRoute: {
      localAddress: '192.0.2.2',
      interfaceIndex: 3,
      gateway: '192.0.2.1',
      interfaceName: 'Wi-Fi',
    },
    proxyIps: ['203.0.113.8'],
    outboundInterface: 'Wi-Fi',
  }));
  const via = vi.fn((): ReturnType<typeof makeServer> | undefined => undefined);
  const tun = createTunNetworkRuntime(
    { prepareRoutingPlan },
    {
      getPerformanceSettings: () => ({
        ...DEFAULT_PERFORMANCE_SETTINGS,
        tunKillSwitch: true,
        windowsKillSwitchExceptions: exceptions,
        bypassIps: empty ? [] : ['192.0.2.7/32'],
        bypassDomains: empty ? [] : ['example.org'],
        directApps: empty ? [] : ['git.exe'],
        tunBlockDnsLeaks: true,
      }),
    },
    'win32',
    guard,
    via,
  );
  const start = vi.fn(
    async (_server: unknown, _mode: unknown, _options?: XrayStartOptions) => {
      log.push('start');
    },
  );
  const xray = {
    start,
    getActivePid: vi.fn((): number | undefined => 1234),
    stop: () => {
      log.push('stop');
    },
    isRunning: () => false,
    awaitPendingStop: async () => {
      log.push('exited');
    },
  };
  const validate = vi.fn(async () => {
    log.push('validate');
    return true;
  });
  const proxy = createProxyNetworkRuntime({
    enable: vi.fn(),
    disable: vi.fn(),
  });
  const runtime = createConnectionRuntime({
    xray,
    proxy,
    tun,
    guard,
    validator: { validate },
  });
  const spec = {
    mode: 'tun' as const,
    protectTun: true,
    server: makeServer({
      protocol: 'hysteria',
      address: 'vpn.example',
      security: 'tls',
      password: 'test',
    }),
    ports: { http: 10809, socks: 10808, api: 10810 },
  };
  return {
    runtime,
    guard,
    spec,
    run,
    marker,
    getActivePid: xray.getActivePid,
    log,
    prepareRoutingPlan,
    via,
    start,
    validate,
  };
}

describe('Windows TUN Kill Switch', () => {
  it.each(['trojan', 'shadowsocks', 'http', 'socks'])(
    'pins the permitted IP in raw %s settings.servers',
    async (protocol) => {
      const { runtime, spec, log, start } = setup();
      const [server] = parseJsonConfigs([
        {
          remarks: 'Legacy profile',
          outbounds: [
            {
              tag: 'proxy',
              protocol,
              settings: {
                servers: [
                  {
                    address: 'vpn.example',
                    port: 443,
                    ...(protocol === 'trojan' || protocol === 'shadowsocks'
                      ? { password: 'test' }
                      : {}),
                    ...(protocol === 'shadowsocks'
                      ? { method: 'aes-128-gcm' }
                      : {}),
                  },
                ],
              },
              streamSettings: {
                network: 'tcp',
                security: 'tls',
                tlsSettings:
                  protocol === 'trojan' ? { serverName: 'front.example' } : {},
              },
            },
          ],
        },
      ]);
      expect(server.address).toBe('vpn.example');
      await runtime.start({ ...spec, server });
      expect(log).toContain('allow 203.0.113.8 443');
      const [bound, , opts] = start.mock.calls[0];
      const cfg = XrayConfigCompiler.compile(bound as typeof server, {
        logPath: 'test.log',
        connectionMode: 'tun',
        killSwitch: true,
        outboundInterface: opts?.outboundInterface,
      });
      const proxy = cfg.outbounds.find((o) => o.tag === 'proxy');
      expect(proxy?.settings).toMatchObject({
        address: '203.0.113.8',
        port: 443,
      });
      expect(proxy?.settings).not.toHaveProperty('servers');
      expect(proxy?.streamSettings).toMatchObject({
        tlsSettings: {
          serverName: protocol === 'trojan' ? 'front.example' : 'vpn.example',
        },
      });
      expect(server.rawConfig?.outbounds[0].settings).toMatchObject({
        servers: [expect.objectContaining({ address: 'vpn.example' })],
      });
    },
  );

  it('locks before stopping or looking up the server and attaches before validating', async () => {
    const { runtime, guard, spec, log, start, prepareRoutingPlan } = setup();
    await runtime.start(spec);
    expect(log).toEqual([
      'lock',
      'stop',
      'exited',
      'resolve vpn.example 1.1.1.1',
      'allow 203.0.113.8 443',
      'start',
      'attach 203.0.113.8 443',
    ]);
    expect(prepareRoutingPlan).toHaveBeenCalledWith(
      expect.objectContaining({ address: '203.0.113.8', sni: 'vpn.example' }),
    );
    expect(start).toHaveBeenCalledWith(
      expect.anything(),
      'tun',
      expect.objectContaining({ blockDnsLeaks: false, guardedVia: null }),
    );
    log.length = 0;
    await runtime.switch({
      ...spec,
      server: makeServer({ address: '[2001:db8::8]', port: 9443 }),
    });
    expect(log).toEqual([
      'lock',
      'stop',
      'exited',
      'allow 2001:db8::8 9443',
      'start',
      'attach 2001:db8::8 9443',
      'validate',
    ]);
    expect(guard.status).toBe('active');
  });
  it('only authorizes the first hop of a proxy chain', async () => {
    const { runtime, spec, log, via, start } = setup();
    via.mockReturnValue(
      makeServer({ uuid: 'entry', address: '192.0.2.4', port: 7443 }),
    );
    await runtime.start(spec);
    expect(log).toContain('allow 192.0.2.4 7443');
    expect(log.some((s) => s.includes('vpn.example'))).toBe(false);
    expect(start).toHaveBeenCalledWith(
      spec.server,
      'tun',
      expect.objectContaining({
        guardedVia: expect.objectContaining({ uuid: 'entry' }),
      }),
    );
  });
  it('never starts Xray or silently drops protection if WFP refuses to lock', async () => {
    const { runtime, spec, run, start, guard } = setup();
    run
      .mockRejectedValueOnce(new Error('WFP unavailable'))
      .mockResolvedValueOnce('off');
    await expect(runtime.start(spec)).rejects.toThrow('Kill Switch');
    expect(start).not.toHaveBeenCalled();
    expect(guard.status).toBeUndefined();
  });
  it('keeps blocking after a failed validation, stop and attempted downgrade', async () => {
    const { runtime, spec, validate, guard, log } = setup();
    await runtime.start(spec);
    validate.mockResolvedValueOnce(false);
    await expect(runtime.switch(spec)).rejects.toThrow('validation');
    await runtime.stop();
    await expect(
      runtime.start({ ...spec, mode: 'proxy', protectTun: false }),
    ).rejects.toThrow('Kill Switch');
    expect(log).not.toContain('unlock');
    expect(guard.status).toBe('active');
  });
  it('retains the lock when attachment fails or a start is cancelled', async () => {
    const { runtime, spec, run, guard, log } = setup();
    run
      .mockImplementationOnce(async () => '')
      .mockResolvedValueOnce('203.0.113.2')
      .mockResolvedValueOnce('')
      .mockRejectedValueOnce(new Error('wrong adapter'));
    await expect(runtime.start(spec)).rejects.toThrow('TUN adapter');
    expect(log).toContain('stop');
    const cancel = new AbortController();
    cancel.abort();
    await expect(runtime.start(spec, cancel.signal)).rejects.toThrow();
    expect(guard.status).toBe('active');
    expect(log).not.toContain('unlock');
  });
  it('does not open general DNS if bootstrap fails or a profile is malformed', async () => {
    const { guard, run } = setup();
    await guard.lock();
    run
      .mockResolvedValueOnce('invalid')
      .mockRejectedValueOnce(new Error('timeout'));
    await expect(
      guard.resolve('vpn.example', ['1.1.1.1', '8.8.8.8']),
    ).rejects.toThrow('HTTPS');
    await expect(
      guard.authorize('allow', { address: 'vpn.example', port: 443 }),
    ).rejects.toThrow();
    await expect(
      guard.authorize('allow', { address: '203.0.113.1', port: 0 }),
    ).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(3);
  });
  it('recovers after a crash, never auto-unlocks and handles a declined UAC prompt', async () => {
    const { guard, marker, run, log } = setup();
    await guard.lock();
    const restarted = new WindowsKillSwitch(marker, run, async () => false);
    expect(restarted.status).toBe('recovery');
    await restarted.recover();
    expect(restarted.status).toBe('active');
    expect(log).toEqual(['lock', 'status']);
    run.mockRejectedValueOnce(new Error('UAC cancelled'));
    await expect(restarted.unlock()).rejects.toThrow('Administrator');
    expect(restarted.status).toBe('recovery');
    expect(fs.existsSync(marker())).toBe(true);
    await restarted.unlock();
    expect(run).toHaveBeenLastCalledWith('request-unlock');
    expect(fs.existsSync(marker())).toBe(false);
    expect(restarted.status).toBeUndefined();
  });
  it('drops a stale marker only on confirmed absence of the sublayer', async () => {
    const { guard, marker, run } = setup();
    await guard.lock();
    const restarted = new WindowsKillSwitch(marker, run);
    run.mockRejectedValueOnce(new Error('access denied'));
    await restarted.recover();
    expect(restarted.status).toBe('recovery');
    run.mockResolvedValueOnce('off');
    await restarted.recover();
    expect(restarted.status).toBeUndefined();
    expect(fs.existsSync(marker())).toBe(false);
  });
  it('enables only explicit Hysteria exclusions at Windows attach', async () => {
    const { runtime, spec, log, start } = setup(true);
    await runtime.start(spec);
    expect(log).toContain('allow 203.0.113.8 443');
    expect(log.slice(-2)).toEqual(['attach 203.0.113.8 443', 'split 1234']);
    const options = start.mock.calls[0]?.[2];
    expect(options?.guardedExceptions).toBeDefined();
    const config = XrayConfigCompiler.compile(spec.server, {
      logPath: 'test.log',
      connectionMode: 'tun',
      killSwitch: true,
      guardedExceptions: options?.guardedExceptions,
      performanceSettings: {
        ...DEFAULT_PERFORMANCE_SETTINGS,
        routingMode: 'apps',
      },
    });
    const rules = config.routing?.rules ?? [];
    const probe = rules.findIndex(
      (r) => r.inboundTag?.includes('http') && r.outboundTag === 'proxy',
    );
    expect(probe).toBeGreaterThanOrEqual(0);
    expect(probe).toBeLessThan(
      rules.findIndex((r) => r.outboundTag === 'direct'),
    );
    expect(rules.filter((r) => r.outboundTag === 'direct')).toEqual([
      expect.objectContaining({ process: ['git.exe'] }),
      expect.objectContaining({ domain: ['domain:example.org'] }),
      expect.objectContaining({ ip: ['192.0.2.7/32'] }),
    ]);
    expect(rules.at(-1)?.outboundTag).toBe('proxy');
    expect(rules).toContainEqual(
      expect.objectContaining({ ip: ['geoip:private'], outboundTag: 'block' }),
    );
  });
  it('keeps strict endpoint permissions with an empty list', async () => {
    const { runtime, spec, log, start } = setup(true, true);
    await runtime.start(spec);
    expect(log.at(-1)).toBe('attach 203.0.113.8 443');
    expect(start.mock.calls[0]?.[2]?.guardedExceptions).toBeUndefined();
  });
  it('restores the block if the core exits before split permissions can attach', async () => {
    const { runtime, spec, log, guard, getActivePid } = setup(true);
    getActivePid.mockReturnValueOnce(undefined);
    await expect(runtime.start(spec)).rejects.toThrow('no active Xray');
    expect(log.at(-1)).toBe('lock');
    expect(guard.status).toBe('active');
  });
  it('parks after split authorization fails and never unlocks', async () => {
    const { runtime, spec, log, guard, run } = setup(true);
    const normal = run.getMockImplementation()!;
    run.mockImplementation(async (op, ...args) => {
      if (op === 'split') throw new Error('WFP unavailable');
      return normal(op, ...args);
    });
    await expect(runtime.start(spec)).rejects.toThrow('Kill Switch');
    expect(log.at(-1)).toBe('lock');
    expect(log).not.toContain('unlock');
    expect(guard.status).toBe('active');
  });
  it('never grants split access for subscription JSON', async () => {
    const { runtime, spec, log } = setup(true);
    await expect(
      runtime.start({ ...spec, server: { ...spec.server, rawConfig: {} } }),
    ).rejects.toThrow('structured server');
    expect(log.some((line) => line.includes('split'))).toBe(false);
  });
  it('suspends split routing without modifying saved settings', () => {
    const { spec } = setup();
    const perf = {
      ...DEFAULT_PERFORMANCE_SETTINGS,
      routingMode: 'sites' as const,
      bypassDomains: ['example.org'],
    };
    const config = XrayConfigCompiler.compile(spec.server, {
      logPath: 'test.log',
      connectionMode: 'tun',
      killSwitch: true,
      performanceSettings: perf,
    });
    expect(config.routing?.rules?.at(-1)?.outboundTag).toBe('proxy');
    expect(JSON.stringify(config.routing)).not.toContain('example.org');
    expect(perf.bypassDomains).toEqual(['example.org']);
    expect(perf.routingMode).toBe('sites');
  });
});
