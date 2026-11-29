import { describe, expect, it } from 'vitest';
import {
  extractSupportedLinks,
  parseDirectLinksFromText,
} from '@/main/services/subscription/linkParsing';
import { parseJsonConfigs } from '@/main/services/subscription/jsonParsing';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import { buildServerDetails } from '@/main/services/serverDetails';
import { describeServer } from '@/renderer/components/servers/serverParts';
import {
  sanitizeDiagnosticPayload,
  sanitizeSensitiveText,
} from '@/shared/sanitizeDiagnostics';
import { DEFAULT_PERFORMANCE_SETTINGS, type VlessConfig } from '@/shared/types';
import type { XrayOutbound, XrayStreamSettings } from '@/shared/xray-types';

const UUID = '3c1a510c-3862-4e0f-b007-786b0146fc14';
// A WireGuard key with the `/` and `+` that panels leave unescaped.
const WG_KEY = 'YGUrNE8fxAViyfIa9fR9/AKCtszIreD96mOQDV+8A3M=';
const WG_PEER = 'aG3yNfo1Dm1NNBv3TUhqcCPKYTE8B5n1zhNb7FCYTEU=';

const b64 = (text: string) => Buffer.from(text).toString('base64');

function parseOne(link: string): VlessConfig {
  const configs = parseDirectLinksFromText(link);
  expect(configs).toHaveLength(1);
  return configs[0]!;
}

function proxyOutbound(
  server: VlessConfig,
  perf = DEFAULT_PERFORMANCE_SETTINGS,
): XrayOutbound {
  return XrayConfigCompiler.compile(server, {
    logPath: '/tmp/xray.log',
    connectionMode: 'proxy',
    performanceSettings: perf,
  }).outbounds.find((outbound) => outbound.tag === 'proxy')!;
}

function vmessLink(json: Record<string, unknown>): string {
  return `vmess://${b64(JSON.stringify(json))}`;
}

describe('vmess:// links', () => {
  it("reads v2rayN's base64 JSON with WebSocket over TLS", () => {
    const server = parseOne(
      vmessLink({
        v: '2',
        ps: 'Tokyo',
        add: 'vm.example.org',
        port: '443',
        id: UUID,
        aid: '0',
        scy: 'chacha20-poly1305',
        net: 'ws',
        type: 'none',
        host: 'cdn.example.org',
        path: '/ws',
        tls: 'tls',
        sni: 'vm.example.org',
        fp: 'chrome',
      }),
    );
    expect(server).toMatchObject({
      protocol: 'vmess',
      name: 'Tokyo',
      address: 'vm.example.org',
      port: 443,
      userId: UUID,
      vmessSecurity: 'chacha20-poly1305',
      type: 'ws',
      security: 'tls',
      host: 'cdn.example.org',
      path: '/ws',
    });
    const outbound = proxyOutbound(server);
    expect(outbound).toMatchObject({
      protocol: 'vmess',
      settings: {
        address: 'vm.example.org',
        port: 443,
        id: UUID,
        security: 'chacha20-poly1305',
      },
    });
    expect(outbound.streamSettings).toMatchObject({
      method: 'websocket',
      security: 'tls',
      wsSettings: { path: '/ws', host: 'cdn.example.org' },
      tlsSettings: { serverName: 'vm.example.org', fingerprint: 'chrome' },
    });
  });

  it('maps type and path to gRPC mode/serviceName, mKCP header/seed, XHTTP mode', () => {
    const base = { add: 'vm.example.org', port: 443, id: UUID, tls: 'tls' };
    expect(
      parseOne(vmessLink({ ...base, net: 'grpc', type: 'multi', path: 'svc' })),
    ).toMatchObject({ type: 'grpc', serviceName: 'svc', mode: 'multi' });
    const kcp = parseOne(
      vmessLink({ ...base, net: 'kcp', type: 'wechat-video', path: 'seed1' }),
    );
    expect(kcp.type).toBe('kcp');
    expect(kcp.finalmask?.udp).toEqual([
      { type: 'mkcp-legacy', settings: { header: '', value: 'seed1' } },
      { type: 'mkcp-legacy', settings: { header: 'wechat', value: '' } },
    ]);
    expect(
      parseOne(
        vmessLink({ ...base, net: 'xhttp', type: 'stream-one', path: '/x' }),
      ),
    ).toMatchObject({ type: 'xhttp', mode: 'stream-one', path: '/x' });
    expect(
      parseOne(vmessLink({ ...base, net: 'tcp', type: 'http', path: '/' })),
    ).toMatchObject({ type: 'tcp', headerType: 'http' });
  });

  it('reads the share-link standard form with the security in encryption', () => {
    const server = parseOne(
      `vmess://${UUID}@vm.example.org:8443?type=grpc&security=tls&sni=vm.example.org&serviceName=g&encryption=aes-128-gcm#Std`,
    );
    expect(server).toMatchObject({
      protocol: 'vmess',
      name: 'Std',
      port: 8443,
      userId: UUID,
      vmessSecurity: 'aes-128-gcm',
      type: 'grpc',
      serviceName: 'g',
    });
  });

  it('keeps one id per server and a different one per user', () => {
    const json = { add: 'vm.example.org', port: 443, id: UUID, net: 'tcp' };
    const first = parseOne(vmessLink({ ...json, ps: 'A' })).uuid;
    expect(parseOne(vmessLink({ ...json, ps: 'B' })).uuid).toBe(first);
    expect(
      parseOne(
        vmessLink({ ...json, id: '11111111-2222-3333-4444-555555555555' }),
      ).uuid,
    ).not.toBe(first);
  });

  it('skips a payload that is neither JSON nor a URL with an id', () => {
    expect(parseDirectLinksFromText('vmess://bm90LWpzb24')).toEqual([]);
  });
});

describe('wireguard:// links', () => {
  const link = `wireguard://${WG_KEY}@wg.example.net:51820?publickey=${encodeURIComponent(WG_PEER)}&address=10.0.0.2%2F32,fd00::2%2F128&reserved=1,2,3&mtu=1280#WG`;

  it('reads a key with a raw / and + and the v2rayN parameters', () => {
    const server = parseOne(link);
    expect(server).toMatchObject({
      protocol: 'wireguard',
      name: 'WG',
      address: 'wg.example.net',
      port: 51820,
      wgSecretKey: WG_KEY,
      wgAddress: ['10.0.0.2/32', 'fd00::2/128'],
      wgPeers: [{ endpoint: 'wg.example.net:51820', publicKey: WG_PEER }],
      wgReserved: [1, 2, 3],
      wgMtu: 1280,
    });
    expect(proxyOutbound(server)).toEqual({
      protocol: 'wireguard',
      tag: 'proxy',
      settings: {
        secretKey: WG_KEY,
        address: ['10.0.0.2/32', 'fd00::2/128'],
        peers: [{ endpoint: 'wg.example.net:51820', publicKey: WG_PEER }],
        mtu: 1280,
        reserved: [1, 2, 3],
      },
    });
  });

  it('reads wg://, other spellings, base64 reserved and an IPv6 endpoint', () => {
    const server = parseOne(
      `wg://${encodeURIComponent(WG_KEY)}@[2001:db8::7]:2408/?public_key=${WG_PEER}&ip=172.16.0.2&reserved=AQID&psk=${WG_PEER}&keepalive=25#W6`,
    );
    expect(server).toMatchObject({
      address: '2001:db8::7',
      port: 2408,
      wgSecretKey: WG_KEY,
      wgAddress: ['172.16.0.2'],
      wgReserved: [1, 2, 3],
      wgPeers: [
        {
          endpoint: '[2001:db8::7]:2408',
          publicKey: WG_PEER,
          preSharedKey: WG_PEER,
          keepAlive: 25,
        },
      ],
    });
  });

  it('skips a link without a peer key or a tunnel address', () => {
    expect(
      parseDirectLinksFromText(
        `wireguard://${WG_KEY}@wg.example.net:51820?address=10.0.0.2`,
      ),
    ).toEqual([]);
    expect(
      parseDirectLinksFromText(
        `wireguard://${WG_KEY}@wg.example.net:51820?publickey=${WG_PEER}`,
      ),
    ).toEqual([]);
  });
});

describe('socks:// links', () => {
  it("reads v2rayN's base64 login, even with a raw /", () => {
    // base64("user:???") is "dXNlcjo/Pz8=": v2rayN leaves the / as is.
    const login = b64('user:???');
    expect(login).toContain('/');
    const server = parseOne(`socks://${login}@px.example.com:1080#Px`);
    expect(server).toMatchObject({
      protocol: 'socks',
      name: 'Px',
      address: 'px.example.com',
      port: 1080,
      username: 'user',
      password: '???',
    });
    const outbound = proxyOutbound(server, {
      ...DEFAULT_PERFORMANCE_SETTINGS,
      muxEnabled: true,
    });
    expect(outbound).toEqual({
      protocol: 'socks',
      tag: 'proxy',
      settings: {
        address: 'px.example.com',
        port: 1080,
        user: 'user',
        pass: '???',
      },
      streamSettings: { sockopt: { tcpFastOpen: true } },
    });
  });

  it('reads socks5:// with a plain login, no login and an IPv6 host', () => {
    expect(
      parseOne('socks5://alice:s%40cret@[2001:db8::9]:1081'),
    ).toMatchObject({
      address: '2001:db8::9',
      port: 1081,
      username: 'alice',
      password: 's@cret',
    });
    const open = parseOne('socks5h://px.example.com:1080');
    expect(open.username).toBeUndefined();
    expect(proxyOutbound(open).settings).toEqual({
      address: 'px.example.com',
      port: 1080,
    });
    // v2rayN writes "no login" as base64(":").
    const none = parseOne(`socks://${b64(':')}@px.example.com`);
    expect(none.port).toBe(1080);
    expect(none.username).toBeUndefined();
  });
});

describe('link extraction', () => {
  it('finds the new schemes in text and leaves subscription URLs alone', () => {
    const text = [
      'vmess://eyJhIjoxfQ== then',
      `wireguard://${WG_KEY}@wg.example.net:51820?publickey=x`,
      '(socks5://u:p@px.example.com:1080), wg://k@h:1',
      'https://sub.example.com/token http://u:p@px.example.com:8080',
    ].join('\n');
    expect(extractSupportedLinks(text)).toEqual([
      'vmess://eyJhIjoxfQ==',
      `wireguard://${WG_KEY}@wg.example.net:51820?publickey=x`,
      'socks5://u:p@px.example.com:1080',
      'wg://k@h:1',
      // A login and a port, no path: an HTTP proxy.
      'http://u:p@px.example.com:8080',
    ]);
  });

  it('redacts the new links and proxy logins in diagnostics', () => {
    expect(sanitizeSensitiveText('got socks5://u:p@h:1 and wg://key@h:2')).toBe(
      'got socks5://*** and wg://***',
    );
    expect(sanitizeDiagnosticPayload({ user: 'u', username: 'u' })).toEqual({
      user: '***REDACTED***',
      username: '***REDACTED***',
    });
  });
});

describe('SOCKS, HTTP and MASQUE in JSON configs', () => {
  const direct = { tag: 'direct', protocol: 'freedom', settings: {} };

  function parse(outbound: Record<string, unknown>): VlessConfig {
    const [server] = parseJsonConfigs([
      { remarks: 'J', outbounds: [outbound, direct] },
    ]);
    expect(server).toBeDefined();
    return server!;
  }

  it('reads the flat SOCKS form and keeps the outbound as given', () => {
    const socks = {
      tag: 'px',
      protocol: 'socks',
      settings: {
        address: 'px.example.com',
        port: 1080,
        user: 'u',
        pass: 'p',
      },
    };
    const server = parse(socks);
    expect(server).toMatchObject({
      protocol: 'socks',
      address: 'px.example.com',
      port: 1080,
      username: 'u',
      password: 'p',
    });
    expect(proxyOutbound(server)).toEqual({ ...socks, tag: 'proxy' });
  });

  it('reads HTTP from servers[0].users[0] and tells servers apart by login', () => {
    const http = (user: string) => ({
      protocol: 'http',
      settings: {
        servers: [
          {
            address: 'px.example.com',
            port: 3128,
            users: [{ user, pass: 'p' }],
          },
        ],
      },
    });
    const server = parse(http('a'));
    expect(server).toMatchObject({
      protocol: 'http',
      address: 'px.example.com',
      port: 3128,
      username: 'a',
    });
    expect(parse(http('b')).uuid).not.toBe(server.uuid);
    expect(proxyOutbound(server).protocol).toBe('http');
  });

  it('reads MASQUE with its HTTP login from masqueSettings', () => {
    const masque = {
      tag: 'proxy',
      protocol: 'masque',
      settings: { address: 'mq.example.org', port: 443 },
      streamSettings: {
        network: 'masque',
        security: 'tls',
        tlsSettings: { serverName: 'mq.example.org' },
        masqueSettings: { user: 'u', pass: 'p' },
      },
    };
    const server = parse(masque);
    expect(server).toMatchObject({
      protocol: 'masque',
      address: 'mq.example.org',
      port: 443,
      username: 'u',
      password: 'p',
    });
    expect(proxyOutbound(server)).toEqual(masque);
  });
});

describe('UI for the new protocols', () => {
  it('names them without a transport and shows the masked login', () => {
    const server = parseOne('socks5://alice:secret@px.example.com:1080');
    expect(describeServer(server)).toBe('SOCKS');
    expect(describeServer({ protocol: 'http', type: 'tcp' })).toBe('HTTP');
    expect(describeServer({ protocol: 'masque' })).toBe('MASQUE');
    const fields = buildServerDetails(server).fields;
    expect(fields.map((field) => field.key)).toEqual([
      'protocol',
      'address',
      'port',
      'username',
      'password',
    ]);
    expect(fields.find((field) => field.key === 'username')?.secret).toBe(true);
  });

  it('streams of the existing protocols are left alone', () => {
    const server = parseOne(
      `vmess://${UUID}@vm.example.org:443?type=ws&security=tls&sni=vm.example.org`,
    );
    expect(describeServer(server)).toBe('VMess · WS');
    expect(
      (proxyOutbound(server).streamSettings as XrayStreamSettings).method,
    ).toBe('websocket');
  });
});
