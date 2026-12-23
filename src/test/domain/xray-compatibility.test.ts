import { describe, expect, it } from 'vitest';
import { bindProxyEndpointToIp } from '@/main/domain/connection/bindProxyEndpoint';
import { attachChain } from '@/main/services/configGenerator/chain';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import { packetConfig } from '@/main/services/macVpn';
import { parseJsonConfigs } from '@/main/services/subscription/jsonParsing';
import { DEFAULT_PERFORMANCE_SETTINGS } from '@/shared/types';
import type { PerformanceSettings } from '@/shared/types';
import type { XrayOutbound, XrayRoutingRule } from '@/shared/xray-types';
import { makeServer } from '@/test/factories';

const id = 'd210be0d-a4e7-459f-8121-9ae011f38891';
const endpoint = { address: 'vpn.example', port: 443 };
const runtime = { connectionMode: 'tun' as const, logPath: 'unused.log' };
const proxy: XrayOutbound = {
  protocol: 'vless',
  tag: 'proxy',
  settings: { ...endpoint, id, encryption: 'none' },
  streamSettings: {
    security: 'tls',
    tlsSettings: { serverName: 'front.example' },
  },
};

function compile(
  outbounds: XrayOutbound[],
  overrides: Partial<PerformanceSettings> = {},
  rules: XrayRoutingRule[] = [],
) {
  return XrayConfigCompiler.compile(
    makeServer({
      rawConfig: { outbounds, routing: { domainStrategy: 'AsIs', rules } },
    }),
    {
      ...runtime,
      performanceSettings: { ...DEFAULT_PERFORMANCE_SETTINGS, ...overrides },
    },
  );
}

describe('Legacy Mux UDP/443 policy', () => {
  const disabledPools = { enabled: true, concurrency: -1, xudpConcurrency: 0 };
  const block = { outboundTag: 'block', network: 'udp', port: '443' };
  it.each([0, -1])(
    'retains the default rejection with XUDP limit %i after LAN exceptions',
    (xudpConcurrency) => {
      const cfg = compile(
        [{ ...proxy, mux: { ...disabledPools, xudpConcurrency } }],
        { bypassDomains: ['bypass.example'] },
      );
      expect(cfg.outbounds![0].settings).not.toHaveProperty('multiplex');
      const rules = cfg.routing!.rules.filter((r) => !r.inboundTag);
      const deny = rules.findIndex(
        (r) =>
          r.network === 'udp' && r.port === '443' && r.outboundTag === 'block',
      );
      expect(rules.slice(0, deny)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ip: ['geoip:private'],
            outboundTag: 'direct',
          }),
          expect.objectContaining({
            domain: ['domain:bypass.example'],
            outboundTag: 'direct',
          }),
        ]),
      );
      expect(deny).toBeGreaterThan(0);
      expect(rules[deny]).toMatchObject(block);
    },
  );

  it('only blocks traffic selected for the proxy in sites mode', () => {
    const cfg = compile(
      [{ ...proxy, mux: { ...disabledPools, xudpProxyUDP443: 'reject' } }],
      {
        routingMode: 'sites',
        proxyDomains: ['target.example'],
        bypassDomains: [],
      },
    );
    const rules = cfg.routing!.rules.filter(
      (r) => !r.inboundTag && r.outboundTag !== 'dns-out',
    );
    const domain = ['domain:target.example'];
    expect(rules[0]).toMatchObject({ ...block, domain });
    expect(rules[1]).toMatchObject({ outboundTag: 'proxy', domain });
    expect(
      rules.filter((r) => r.port === '443' && r.network === 'udp'),
    ).toHaveLength(1);
    expect(rules.at(-1)?.outboundTag).toBe('direct');
  });

  it('keeps selectors and intersects port and network filters', () => {
    const rules: XrayRoutingRule[] = ['tcp', 'udp', 'tcp,udp'].map(
      (network, i) => ({
        type: 'field',
        network,
        port: i === 1 ? '53,80-100' : '80,440-445',
        domain: ['full:host' + i + '.example'],
        outboundTag: 'proxy',
      }),
    );
    const result = compile([{ ...proxy, mux: disabledPools }], {}, rules)
      .routing!.rules;
    const copies = result.filter(
      (r) =>
        r.domain?.[0]?.startsWith('full:host') && r.outboundTag === 'block',
    );
    expect(copies).toEqual([{ ...rules[2], ...block }]);
  });

  it.each([
    { enabled: false },
    { concurrency: 6 },
    { xudpConcurrency: 6 },
    { xudpProxyUDP443: 'skip' },
    { xudpProxyUDP443: 'allow' },
  ])('avoids extra routing for %j', (options) => {
    const cfg = compile([{ ...proxy, mux: { ...disabledPools, ...options } }]);
    expect(cfg.routing!.rules).not.toContainEqual(
      expect.objectContaining(block),
    );
  });

  it('scopes catch-all UDP rules to IP matching under IPIfNonMatch', () => {
    const cfg = XrayConfigCompiler.compile(
      makeServer({
        rawConfig: {
          outbounds: [
            {
              ...proxy,
              mux: {
                enabled: true,
                concurrency: 8,
                xudpConcurrency: -1,
                xudpProxyUDP443: 'reject',
              },
            },
          ],
          routing: {
            domainStrategy: 'IPIfNonMatch',
            rules: [
              { type: 'field', ip: ['203.0.113.0/24'], outboundTag: 'block' },
            ],
          },
        },
      }),
      runtime,
    );
    const rules = cfg.routing!.rules;
    const ipBlock = rules.findIndex(
      (r) =>
        !r.inboundTag &&
        r.outboundTag === 'block' &&
        Array.isArray(r.ip) &&
        r.ip.includes('203.0.113.0/24'),
    );
    const catchAllBlock = rules.findIndex(
      (r) =>
        !r.inboundTag &&
        r.outboundTag === 'block' &&
        r.network === 'udp' &&
        r.port === '443',
    );
    const catchAllUdp = rules.findIndex(
      (r) =>
        !r.inboundTag &&
        r.outboundTag === 'proxy-udp' &&
        r.network === 'udp',
    );
    expect(ipBlock).toBeGreaterThanOrEqual(0);
    expect(catchAllBlock).toBeGreaterThan(ipBlock);
    expect(catchAllUdp).toBeGreaterThan(catchAllBlock);
    expect(rules[catchAllBlock]).toMatchObject({
      ip: ['0.0.0.0/0', '::/0'],
      network: 'udp',
      port: '443',
      outboundTag: 'block',
    });
    expect(rules[catchAllUdp]).toMatchObject({
      ip: ['0.0.0.0/0', '::/0'],
      network: 'udp',
      outboundTag: 'proxy-udp',
    });
  });
});

describe('Legacy TCP Mux with XUDP explicitly disabled', () => {
  const mux = { enabled: true, concurrency: 8, xudpConcurrency: -1 };
  const split = { ...proxy, mux };
  it.each(['allow', 'skip', 'reject'])(
    'preserves %s without sharing TCP sessions',
    (xudpProxyUDP443) => {
      const server = { ...split, mux: { ...mux, xudpProxyUDP443 } };
      const original = structuredClone(server);
      const cfg = compile([server], { bypassDomains: ['bypass.example'] });
      const udp = cfg.outbounds!.find((o) => o.tag === 'proxy-udp')!;
      expect(udp).toMatchObject({ ...proxy, tag: 'proxy-udp' });
      expect(udp.settings).not.toHaveProperty('multiplex');
      expect(udp).not.toHaveProperty('mux');
      expect(cfg.outbounds![0].settings?.multiplex).toMatchObject({
        maxInnerConns: 8,
        xudpMaxInnerConns: 0,
        xudpProxyUDP443,
      });
      const rules = cfg.routing!.rules;
      const index = rules.findIndex(
        (rule) => rule.outboundTag === 'proxy-udp' && !rule.inboundTag,
      );
      expect(index).toBeGreaterThan(
        rules.findIndex((rule) => rule.ip?.includes('geoip:private')),
      );
      expect(rules[index]).toEqual({
        type: 'field',
        network: 'udp',
        outboundTag: 'proxy-udp',
      });
      expect(
        rules
          .slice(0, index)
          .some((rule) => rule.outboundTag === 'block' && rule.port === '443'),
      ).toBe(xudpProxyUDP443 === 'reject');
      expect(server).toEqual(original);
    },
  );
  it('keeps selective sites and default direct separate for VMess', () => {
    const cfg = compile(
      [{ ...split, protocol: 'vmess', settings: { ...endpoint, id } }],
      {
        routingMode: 'sites',
        proxyDomains: ['target.example'],
        bypassDomains: [],
      },
    );
    const rules = cfg.routing!.rules.filter(
      (r) => !r.inboundTag && r.outboundTag !== 'dns-out',
    );
    expect(rules.slice(0, 3).map((r) => r.outboundTag)).toEqual([
      'block',
      'proxy-udp',
      'proxy',
    ]);
    expect(rules[1]).toMatchObject({
      domain: ['domain:target.example'],
      network: 'udp',
    });
    expect(rules.at(-1)?.outboundTag).toBe('direct');
    expect(rules.filter((r) => r.outboundTag === 'proxy-udp')).toHaveLength(1);
  });
  it('copies the pinned endpoint and the first hop for both TCP and UDP', () => {
    const [server] = parseJsonConfigs([{ outbounds: [split] }]);
    const pinned = bindProxyEndpointToIp(server, '192.0.2.17', true);
    const cfg = XrayConfigCompiler.compile(pinned, {
      ...runtime,
      killSwitch: true,
      via: makeServer({ security: 'tls', address: '192.0.2.12' }),
    });
    const udp = cfg.outbounds!.find((o) => o.tag === 'proxy-udp');
    expect(udp).toMatchObject({
      settings: { address: '192.0.2.17', id },
      streamSettings: { sockopt: { dialerProxy: 'chain-via' } },
    });
    expect(udp?.streamSettings).toEqual(cfg.outbounds![0].streamSettings);
  });
  it('keeps the existing shared pool for zero and respects explicit native options', () => {
    const native = {
      maxInnerConns: 8,
      xudpMaxInnerConns: 0,
      xudpProxyUDP443: 'reject',
    };
    for (const outbound of [
      { ...proxy, mux: { ...mux, xudpConcurrency: 0 } },
      { ...proxy, mux: { ...mux, enabled: false } },
      { ...proxy, settings: { ...proxy.settings, multiplex: native } },
      {
        ...proxy,
        settings: {
          ...proxy.settings,
          multiplex: { ...native, maxInnerConns: 0 },
        },
      },
    ]) {
      const cfg = compile([outbound]);
      expect(cfg.outbounds!.some((o) => o.tag === 'proxy-udp')).toBe(false);
      expect(
        cfg.routing!.rules.some(
          (r) =>
            r.network === 'udp' &&
            r.port === '443' &&
            r.outboundTag === 'block',
        ),
      ).toBe(false);
    }
  });
  it('rebuilds the UDP path at the new pinned IP after re-import', () => {
    const source = compile([
      { ...split, mux: { ...mux, xudpProxyUDP443: 'allow' } },
    ]);
    const [reimported] = parseJsonConfigs([source]);
    const cfg = XrayConfigCompiler.compile(
      bindProxyEndpointToIp(reimported, '192.0.2.21', true),
      runtime,
    );
    const copies = cfg.outbounds!.filter((o) => o.tag === 'proxy-udp');
    expect(copies).toHaveLength(1);
    expect(copies[0].settings).toEqual({
      ...proxy.settings,
      address: '192.0.2.21',
    });
    expect(cfg.routing!.rules).toContainEqual({
      type: 'field',
      network: 'udp',
      outboundTag: 'proxy-udp',
    });
  });

  it('cannot redirect UDP to an outbound supplied under the generated tag', () => {
    expect(() =>
      compile([split, { tag: 'proxy-udp', protocol: 'freedom', settings: {} }]),
    ).toThrow(/proxy-udp/);
  });

  it('strips generated udp/443 block rules on re-import without duplicating or leaking into sites mode', () => {
    const customBlock: XrayRoutingRule = {
      type: 'field',
      domain: ['domain:ads.example'],
      network: 'udp',
      port: '443',
      outboundTag: 'block',
    };
    const source = compile(
      [{ ...split, mux: { ...mux, xudpProxyUDP443: 'reject' } }],
      {},
      [customBlock],
    );
    const [reimported] = parseJsonConfigs([source]);
    const allMode = XrayConfigCompiler.compile(reimported, runtime);
    expect(
      allMode.routing!.rules.filter(
        (r) =>
          !r.inboundTag &&
          r.outboundTag === 'block' &&
          r.network === 'udp' &&
          r.port === '443' &&
          !r.domain,
      ),
    ).toHaveLength(1);
    const sitesMode = XrayConfigCompiler.compile(reimported, {
      ...runtime,
      performanceSettings: {
        ...DEFAULT_PERFORMANCE_SETTINGS,
        routingMode: 'sites',
        proxyDomains: ['target.example'],
        bypassDomains: [],
      },
    });
    expect(
      sitesMode.routing!.rules.some(
        (r) =>
          !r.inboundTag &&
          r.outboundTag === 'block' &&
          r.network === 'udp' &&
          r.port === '443' &&
          !r.domain,
      ),
    ).toBe(false);
    expect(sitesMode.routing!.rules).toContainEqual(customBlock);
  });

  it('chains proxy-udp explicitly even when outbounds do not share references', () => {
    const base = JSON.parse(
      JSON.stringify(
        compile([{ ...split, mux: { ...mux, xudpProxyUDP443: 'allow' } }]),
      ),
    ) as ReturnType<typeof compile>;
    const via = XrayConfigCompiler.compile(
      makeServer({ security: 'tls', address: '192.0.2.12' }),
      runtime,
    );
    attachChain(base, via);
    const chainedProxy = base.outbounds!.find((o) => o.tag === 'proxy');
    const chainedUdp = base.outbounds!.find((o) => o.tag === 'proxy-udp');
    expect(chainedProxy?.streamSettings?.sockopt).toMatchObject({
      dialerProxy: 'chain-via',
    });
    expect(chainedUdp?.streamSettings?.sockopt).toMatchObject({
      dialerProxy: 'chain-via',
    });
  });
});

describe('Case-insensitive credentials from legacy subscriptions', () => {
  const mixed = { Address: endpoint.address, Port: endpoint.port };
  const users = [{ User: 'user', Pass: 'password' }];
  it.each([
    [
      'vless',
      {
        VNext: [
          {
            ...mixed,
            Users: [
              { ID: id, Encryption: 'none', Address: 'wrong.example', Port: 1 },
            ],
          },
        ],
      },
      { id, encryption: 'none' },
    ],
    [
      'vmess',
      { vnext: [{ ...mixed, Users: [{ Id: id, Security: 'auto' }] }] },
      { id, security: 'auto' },
    ],
    [
      'trojan',
      { Servers: [{ ...mixed, Password: 'secret' }] },
      { password: 'secret' },
    ],
    [
      'shadowsocks',
      { Servers: [{ ...mixed, Password: 'secret', Method: 'aes-128-gcm' }] },
      { password: 'secret', method: 'aes-128-gcm' },
    ],
    [
      'http',
      { Servers: [{ ...mixed, Users: users }] },
      { user: 'user', pass: 'password' },
    ],
    [
      'socks',
      { servers: [{ ...mixed, Users: users }] },
      { user: 'user', pass: 'password' },
    ],
  ] as const)(
    'imports %s and pins the same endpoint without changing the saved JSON',
    (protocol, settings, auth) => {
      const original = { outbounds: [{ ...proxy, protocol, settings }] };
      const saved = structuredClone(original);
      const [server] = parseJsonConfigs([original]);
      expect(server).toMatchObject(endpoint);
      const [canonical] = parseJsonConfigs([
        {
          outbounds: [
            { ...proxy, protocol, settings: { ...endpoint, ...auth } },
          ],
        },
      ]);
      expect(server.uuid).toBeTruthy();
      expect(server.uuid).toBe(canonical.uuid);
      const address = '192.0.2.17';
      const pinned = bindProxyEndpointToIp(server, address, true);
      const cfg = XrayConfigCompiler.compile(pinned, runtime);
      expect(cfg.outbounds![0].settings).toEqual({
        ...endpoint,
        address,
        ...auth,
      });
      expect(original).toEqual(saved);
      expect(server.rawConfig).toEqual(saved);
    },
  );

  it('never replaces a pinned address with an alias or changes header names', () => {
    const headers = { User: 'literal', ID: 'also literal' };
    const settings = {
      ...endpoint,
      Address: 'wrong.example',
      User: 'login',
      Pass: 'pw',
      headers,
    };
    const cfg = compile([{ ...proxy, protocol: 'http', settings }]);
    expect(cfg.outbounds![0].settings).toEqual({
      ...endpoint,
      user: 'login',
      pass: 'pw',
      headers,
    });
  });
});

describe('XHTTP settings on 26.12.22', () => {
  it.each([
    ['10 mbps', 'force-brutal'],
    [undefined, undefined],
    ['0 mbps', undefined],
  ])(
    'migrates Brutal with uplink %s on a structured link',
    (brutalUp, congestion) => {
      const xhttpExtra = { scMaxEachPostBytes: '0-4096' };
      const quicParams = { congestion: 'brutal', brutalUp };
      const cfg = XrayConfigCompiler.compile(
        makeServer({
          type: 'xhttp',
          security: 'tls',
          sni: 'vpn.example',
          alpn: ['h3'],
          xhttpExtra,
          finalmask: { quicParams },
        }),
        runtime,
      );
      expect(cfg.outbounds![0].streamSettings).toMatchObject({
        xhttpSettings: { extra: { scMaxEachPostBytes: 4096 } },
      });
      expect(cfg.outbounds![0].streamSettings?.finalmask).toEqual({
        quicParams: { brutalUp, ...(congestion ? { congestion } : {}) },
      });
      expect(quicParams.congestion).toBe('brutal');
      expect(xhttpExtra.scMaxEachPostBytes).toBe('0-4096');
    },
  );
  it.each([
    ['0-4096', 4096],
    ['1-4096', '1-4096'],
    [0, 0],
  ])('normalizes the top-level range %s with XMUX', (input, expected) => {
    const streamSettings = {
      network: 'xhttp',
      security: 'tls',
      xhttpSettings: { scMaxEachPostBytes: input },
    };
    const cfg = compile([{ ...proxy, streamSettings }], {
      xhttpMaxConnections: 5,
    });
    expect(cfg.outbounds![0].streamSettings).toMatchObject({
      xhttpSettings: {
        extra: { scMaxEachPostBytes: expected, xmux: { maxConnections: 5 } },
      },
    });
    expect(streamSettings.xhttpSettings.scMaxEachPostBytes).toBe(input);
  });

  it.each([['h2'], ['h2', 'h3'], []])(
    'clears the unused legacy congestion option for ALPN %j',
    (...alpn) => {
      const cfg = compile([
        {
          ...proxy,
          streamSettings: {
            network: 'xhttp',
            security: 'tls',
            tlsSettings: { alpn },
            finalmask: {
              quicParams: {
                congestion: 'brutal',
                brutalUp: '10 mbps',
                brutalDown: '15 mbps',
              },
            },
          },
        },
      ]);
      expect(cfg.outbounds![0].streamSettings?.finalmask).toEqual({
        quicParams: { brutalUp: '10 mbps', brutalDown: '15 mbps' },
      });
    },
  );
  it('migrates a split download stream with its own H3 settings without editing the saved link', () => {
    const downloadSettings = {
      network: 'xhttp',
      security: 'tls',
      tlsSettings: { alpn: ['h3'] },
      finalmask: { quicParams: { congestion: 'brutal', brutalUp: '10 mbps' } },
      xhttpSettings: { scMaxEachPostBytes: '0-4096' },
    };
    const original = structuredClone(downloadSettings);
    const cfg = XrayConfigCompiler.compile(
      makeServer({
        security: 'tls',
        type: 'xhttp',
        xhttpExtra: { downloadSettings },
      }),
      runtime,
    );
    expect(cfg.outbounds![0].streamSettings).toMatchObject({
      xhttpSettings: {
        extra: {
          downloadSettings: {
            finalmask: { quicParams: { congestion: 'force-brutal' } },
            xhttpSettings: { scMaxEachPostBytes: 4096 },
          },
        },
      },
    });
    expect(downloadSettings).toEqual(original);
  });
  it('keeps native congestion, valid POST limits and pacing when injecting XMUX', () => {
    const settings = {
      scMaxEachPostBytes: '2048-4096',
      scMinPostsIntervalMs: 3,
      headers: { 'X-Mode': 'fast' },
    };
    const cfg = compile([
      {
        ...proxy,
        streamSettings: {
          method: 'xhttp',
          security: 'tls',
          tlsSettings: { alpn: ['h3'] },
          finalmask: { quicParams: { congestion: 'reno' } },
          xhttpSettings: { path: '/test', ...settings },
        },
      },
    ]);
    expect(cfg.outbounds![0].streamSettings).toMatchObject({
      finalmask: { quicParams: { congestion: 'reno' } },
      xhttpSettings: { path: '/test', extra: settings },
    });
  });

  it('handles the splitHTTP alias while leaving Hysteria congestion intact', () => {
    const finalmask = {
      quicParams: { congestion: 'brutal', brutalUp: '10 mbps' },
    };
    const cfg = compile([
      {
        ...proxy,
        streamSettings: {
          network: 'splithttp',
          security: 'tls',
          tlsSettings: { alpn: ['h3'] },
          splithttpSettings: { extra: { scMaxEachPostBytes: '0-512' } },
          finalmask,
        },
      },
      {
        tag: 'other',
        protocol: 'hysteria',
        streamSettings: { network: 'hysteria', security: 'tls', finalmask },
      },
    ]);
    expect(cfg.outbounds![0].streamSettings).toMatchObject({
      splithttpSettings: { extra: { scMaxEachPostBytes: 512 } },
      finalmask: { quicParams: { congestion: 'force-brutal' } },
    });
    expect(
      cfg.outbounds!.find((o) => o.tag === 'other')?.streamSettings,
    ).toMatchObject({ finalmask });
  });
});

describe('Reserved block outbound', () => {
  it.each([undefined, { type: 'http' }])(
    'can import its own firewall and keep the blackhole response %j on macOS',
    (response) => {
      const source = compile([
        proxy,
        { protocol: 'blackhole', tag: 'block', settings: { response } },
      ]);
      const [reimported] = parseJsonConfigs([source]);
      const cfg = XrayConfigCompiler.compile(reimported, runtime);
      expect(cfg.outbounds!.find((o) => o.tag === 'block')).toEqual(
        source.outbounds!.find((o) => o.tag === 'block'),
      );
      const native = packetConfig(cfg, true);
      expect(native.outbounds!.find((o) => o.tag === 'block')).toEqual({
        protocol: 'blackhole',
        tag: 'block',
        settings: response ? { response } : {},
      });
      expect(native.outbounds!.find((o) => o.tag === 'direct')).toEqual({
        protocol: 'blackhole',
        tag: 'direct',
        settings: {},
      });
    },
  );
  const deny = { action: 'block', delay: 0, logLevel: 'none' };
  it.each([
    { settings: {} },
    { settings: { firewall: [{ ...deny, action: 'allow' }] } },
    { settings: { firewall: [{ ...deny, port: '80' }] } },
    { settings: { firewall: [deny, { action: 'allow' }] } },
    { settings: { firewall: [deny], redirect: 'other.example:80' } },
    {
      settings: { firewall: [deny] },
      streamSettings: { sockopt: { dialerProxy: 'direct' } },
    },
  ])('rejects a noncanonical freedom outbound %j', (options) => {
    expect(() =>
      compile([proxy, { protocol: 'freedom', tag: 'block', ...options }]),
    ).toThrow(/tag "block"/);
  });

  it('strips dialerProxy, proxySettings and extra fields when migrating legacy blackhole', () => {
    const source = compile([
      proxy,
      {
        protocol: 'blackhole',
        tag: 'block',
        settings: { response: { type: 'http' } },
        streamSettings: { sockopt: { dialerProxy: 'direct' } },
        proxySettings: { tag: 'direct' },
        sendThrough: '192.0.2.1',
        targetStrategy: 'UseIP',
      } as XrayOutbound,
    ]);
    const block = source.outbounds!.find((o) => o.tag === 'block');
    expect(block).toEqual({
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
    const [reimported] = parseJsonConfigs([source]);
    expect(
      XrayConfigCompiler.compile(reimported, runtime).outbounds!.find(
        (o) => o.tag === 'block',
      ),
    ).toEqual(block);
  });
});
