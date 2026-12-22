import { describe, expect, it } from 'vitest';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import { parseJsonConfigs } from '@/main/services/subscription/jsonParsing';
import { DEFAULT_PERFORMANCE_SETTINGS } from '@/shared/types';
import type { XrayOutbound } from '@/shared/xray-types';
import { makeServer } from '@/test/factories';

const id = 'd210be0d-a4e7-459f-8121-9ae011f38891';
const endpoint = { address: 'vpn.example', port: 443 };
const identity = { level: 2, email: 'legacy@example.org' };
const httpAuth = { user: 'user', pass: 'password' };
const runtime = { connectionMode: 'tun' as const, logPath: 'unused.log' };
const proxy = (
  protocol: string,
  settings: Record<string, unknown>,
): XrayOutbound => ({
  protocol,
  tag: 'proxy',
  settings,
  streamSettings: {
    security: 'tls',
    tlsSettings: { serverName: 'front.example' },
  },
});
const legacy = (account: Record<string, unknown>) => ({
  vnext: [{ ...endpoint, users: [{ ...identity, ...account }] }],
});

function compile(outbound: XrayOutbound, ...extra: XrayOutbound[]) {
  return XrayConfigCompiler.compile(
    makeServer({ rawConfig: { outbounds: [outbound, ...extra] } }),
    {
      ...runtime,
      performanceSettings: {
        ...DEFAULT_PERFORMANCE_SETTINGS,
        muxEnabled: true,
      },
    },
  ).outbounds;
}

describe('Xray 26.12.22 subscription compatibility', () => {
  it.each([
    [
      'vless',
      legacy({
        id,
        encryption: 'none',
        flow: 'xtls-rprx-vision',
        address: 'wrong.example',
        port: 1,
      }),
      { id, encryption: 'none', flow: 'xtls-rprx-vision' },
    ],
    [
      'vmess',
      legacy({ id, security: 'zero', experiments: 'test' }),
      { id, security: 'auto', experiments: 'test' },
    ],
    [
      'trojan',
      { servers: [{ ...endpoint, ...identity, password: 'secret' }] },
      { password: 'secret' },
    ],
    [
      'shadowsocks',
      {
        servers: [
          {
            ...endpoint,
            ...identity,
            method: 'aes-128-gcm',
            password: 'secret',
          },
        ],
      },
      { method: 'aes-128-gcm', password: 'secret' },
    ],
    [
      'socks',
      { servers: [{ ...endpoint, users: [{ ...identity, ...httpAuth }] }] },
      httpAuth,
    ],
    [
      'http',
      {
        headers: { 'X-Test': '1' },
        servers: [{ ...endpoint, users: [{ ...identity, ...httpAuth }] }],
      },
      { ...httpAuth, headers: { 'X-Test': '1' } },
    ],
  ] as const)(
    'imports legacy %s without changing the saved JSON',
    (protocol, settings, expected) => {
      const [server] = parseJsonConfigs([
        { outbounds: [proxy(protocol, settings)] },
      ]);
      const original = structuredClone(server.rawConfig);
      const cfg = XrayConfigCompiler.compile(server, runtime);
      expect(cfg.outbounds[0]).toMatchObject({
        protocol,
        streamSettings: { tlsSettings: { serverName: 'front.example' } },
      });
      expect(cfg.outbounds[0].settings).toEqual({
        ...endpoint,
        ...identity,
        ...expected,
      });
      expect(server.rawConfig).toEqual(original);
      expect(XrayConfigCompiler.compile(server, runtime).outbounds).toEqual(
        cfg.outbounds,
      );
    },
  );

  it('flattens the first hop and migrates an independent outbound without enabling global Mux on it', () => {
    const via = makeServer({
      rawConfig: {
        outbounds: [
          proxy('socks', { servers: [{ ...endpoint, users: [httpAuth] }] }),
        ],
      },
    });
    const cfg = XrayConfigCompiler.compile(
      makeServer({ security: 'tls', sni: 'example.org' }),
      { ...runtime, via },
    );
    expect(cfg.outbounds.find((o) => o.tag === 'chain-via')?.settings).toEqual({
      ...endpoint,
      ...httpAuth,
    });
    const outputs = compile(proxy('vmess', { ...endpoint, id }), {
      ...proxy('vmess', legacy({ id })),
      tag: 'second',
    });
    expect(outputs.find((o) => o.tag === 'second')?.settings).toEqual({
      ...endpoint,
      ...identity,
      id,
    });
  });

  it('prefers flat endpoints and native multiplex settings over stale legacy fields', () => {
    const multiplex = {
      maxInnerConns: 3,
      maxReuseTimes: 25,
      xudpMaxInnerConns: 4,
      xudpProxyUDP443: 'allow',
    };
    const [out] = compile({
      ...proxy('vmess', { ...endpoint, id, vnext: [], multiplex }),
      mux: { enabled: false },
    });
    expect(out.settings).toEqual({ ...endpoint, id, multiplex });
    expect(out).not.toHaveProperty('mux');
  });

  it('translates legacy Mux including UDP-only mode and honors explicit opt-out', () => {
    const outbound = proxy('vmess', legacy({ id }));
    const [out] = compile({
      ...outbound,
      mux: {
        enabled: true,
        concurrency: -1,
        xudpConcurrency: 6,
        xudpProxyUDP443: 'skip',
      },
    });
    expect(out.settings?.multiplex).toEqual({
      maxInnerConns: 0,
      xudpMaxInnerConns: 6,
      xudpProxyUDP443: 'skip',
    });
    expect(out).not.toHaveProperty('mux');
    expect(
      compile({ ...outbound, mux: { enabled: false } })[0].settings,
    ).not.toHaveProperty('multiplex');
    expect(
      compile({
        ...proxy('trojan', { ...endpoint, password: 'secret' }),
        mux: { enabled: true },
      })[0],
    ).not.toHaveProperty('mux');
  });

  it('does not silently pick one endpoint or one account', () => {
    expect(() =>
      compile(proxy('socks', { servers: [endpoint, endpoint] })),
    ).toThrow(/exactly one entry in servers/);
    expect(() =>
      compile(
        proxy('vless', { vnext: [{ ...endpoint, users: [{ id }, { id }] }] }),
      ),
    ).toThrow(/exactly one entry in users/);
  });

  it('keeps unconditional blocking and preserves the subscription firewall ahead of obsolete finalRules', () => {
    const modern = { action: 'block', port: '25' };
    const outputs = compile(
      proxy('vmess', { ...endpoint, id }),
      {
        tag: 'direct',
        protocol: 'freedom',
        settings: { firewall: [modern], finalRules: [{ action: 'allow' }] },
      },
      {
        tag: 'block',
        protocol: 'blackhole',
        settings: { response: { type: 'http' } },
      },
    );
    expect(outputs.find((o) => o.tag === 'direct')?.settings).toEqual({
      firewall: [
        expect.objectContaining({ action: 'block', delay: 0 }),
        modern,
      ],
    });
    expect(outputs.find((o) => o.tag === 'block')).toEqual({
      tag: 'block',
      protocol: 'freedom',
      settings: {
        firewall: [
          {
            action: 'block',
            delay: 0,
            logLevel: 'none',
            reply: { type: 'http' },
          },
        ],
      },
    });
  });
});
