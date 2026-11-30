import { describe, expect, it } from 'vitest';
import {
  extractSupportedLinks,
  parseDirectLinksFromText,
} from '@/main/services/subscription/linkParsing';
import { parseJsonConfigs } from '@/main/services/subscription/jsonParsing';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import { describeServer } from '@/renderer/components/servers/serverParts';
import { DEFAULT_PERFORMANCE_SETTINGS, type VlessConfig } from '@/shared/types';
import type { XrayOutbound } from '@/shared/xray-types';

function parseOne(link: string): VlessConfig {
  const configs = parseDirectLinksFromText(link);
  expect(configs).toHaveLength(1);
  return configs[0]!;
}

function proxyOutbound(server: VlessConfig): XrayOutbound {
  return XrayConfigCompiler.compile(server, {
    logPath: '/tmp/xray.log',
    connectionMode: 'proxy',
    performanceSettings: { ...DEFAULT_PERFORMANCE_SETTINGS, muxEnabled: true },
  }).outbounds.find((outbound) => outbound.tag === 'proxy')!;
}

describe('http:// and https:// proxy links', () => {
  it('reads an HTTP proxy with a login', () => {
    const server = parseOne('http://alice:s%40cret@px.example.com:8080#Office');
    expect(server).toMatchObject({
      protocol: 'http',
      name: 'Office',
      address: 'px.example.com',
      port: 8080,
      username: 'alice',
      password: 's@cret',
    });
    expect(server.security).toBeUndefined();
    expect(proxyOutbound(server)).toEqual({
      protocol: 'http',
      tag: 'proxy',
      settings: {
        address: 'px.example.com',
        port: 8080,
        user: 'alice',
        pass: 's@cret',
      },
      streamSettings: { sockopt: { tcpFastOpen: true } },
    });
    expect(describeServer(server)).toBe('HTTP');
  });

  it("reads HTTPS with v2rayN's base64 login and dials it over TLS", () => {
    // base64("user:???") has a raw "/".
    const server = parseOne(
      `https://${Buffer.from('user:???').toString('base64')}@px.example.com:443#Tls`,
    );
    expect(server).toMatchObject({
      protocol: 'http',
      username: 'user',
      password: '???',
      security: 'tls',
      sni: 'px.example.com',
    });
    expect(proxyOutbound(server).streamSettings).toEqual({
      sockopt: { tcpFastOpen: true },
      security: 'tls',
      tlsSettings: {
        serverName: 'px.example.com',
        alpn: ['http/1.1'],
        fingerprint: 'chrome',
      },
    });
    expect(describeServer(server)).toBe('HTTPS');
  });

  it('reads an open proxy that has a name', () => {
    const server = parseOne('http://[2001:db8::3]:3128/#Open');
    expect(server).toMatchObject({ address: '2001:db8::3', port: 3128 });
    expect(server.username).toBeUndefined();
  });

  it('leaves subscription URLs and pages alone', () => {
    for (const url of [
      'https://sub.example.com/sub/token',
      'https://sub.example.com:2096/sub/token#Mine',
      'https://user:pass@sub.example.com:8443/api/sub',
      'https://sub.example.com:8443?token=abc',
      'http://px.example.com:8080',
      'https://example.com#top',
      'https://example.com',
    ]) {
      expect(extractSupportedLinks(url), url).toEqual([]);
    }
  });

  it('picks proxies out of mixed text', () => {
    expect(
      extractSupportedLinks(
        'sub: https://sub.example.com/s/t, proxy: http://u:p@px.example.com:8080#A.',
      ),
    ).toEqual(['http://u:p@px.example.com:8080#A']);
  });

  // v7.29.0 lost these: the whole https:// URL was matched as one candidate
  // and dropped, the link inside it with it.
  it('still finds proxy links inside another URL', () => {
    const vless =
      'vless://3c1a510c-3862-4e0f-b007-786b0146fc14@nl.example.net:443%3Fsecurity%3Dtls%23S';
    expect(
      extractSupportedLinks(
        [
          `https://t.me/share/url?url=${vless}`,
          'and https://sub.example.com/x?link=trojan://p@tj.example.com:443#T',
          'then http://u:p@px.example.com:8080#Office',
        ].join(' '),
      ),
    ).toEqual([
      vless,
      'trojan://p@tj.example.com:443#T',
      'http://u:p@px.example.com:8080#Office',
    ]);
  });

  it('keeps a URL inside a proxy link part of that link', () => {
    expect(
      extractSupportedLinks(
        'trojan://p@tj.example.com:443#see-http://u:p@px.example.com:8080',
      ),
    ).toEqual([
      'trojan://p@tj.example.com:443#see-http://u:p@px.example.com:8080',
    ]);
  });

  it('fragments the TLS handshake of an HTTPS proxy, from a link or JSON', () => {
    const perf = {
      ...DEFAULT_PERFORMANCE_SETTINGS,
      tlsFragment: 'standard' as const,
    };
    const fragment = {
      type: 'fragment',
      settings: { packets: 'tlshello', length: '100-200', delay: '10-20' },
    };
    const finalmask = (server: VlessConfig) =>
      (
        XrayConfigCompiler.compile(server, {
          logPath: '/tmp/xray.log',
          connectionMode: 'proxy',
          performanceSettings: perf,
        }).outbounds.find((o) => o.tag === 'proxy')!.streamSettings as {
          finalmask?: unknown;
        }
      ).finalmask;
    expect(finalmask(parseOne('https://u:p@px.example.com:443#T'))).toEqual({
      tcp: [fragment],
    });
    expect(
      finalmask(parseOne('http://u:p@px.example.com:8080#P')),
    ).toBeUndefined();
    const [json] = parseJsonConfigs([
      {
        remarks: 'J',
        outbounds: [
          {
            tag: 'proxy',
            protocol: 'http',
            settings: { address: 'px.example.com', port: 443 },
            streamSettings: { security: 'tls', tlsSettings: {} },
          },
        ],
      },
    ]);
    expect(finalmask(json!)).toEqual({ tcp: [fragment] });
  });
});
