import { describe, expect, it } from 'vitest';
import { parseDirectLinksFromText } from '@/main/services/subscription/linkParsing';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import { normalizePerformanceSettings } from '@/shared/performanceSettings';
import {
  DEFAULT_PERFORMANCE_SETTINGS,
  type ConnectionMode,
  type PerformanceSettings,
} from '@/shared/types';
import type { XrayConfig, XrayInbound } from '@/shared/xray-types';

const UUID = '3c1a510c-3862-4e0f-b007-786b0146fc14';
const [SERVER] = parseDirectLinksFromText(
  `vless://${UUID}@srv.example.org:443?type=tcp&security=tls&sni=srv.example.org#S`,
);

function compile(
  mode: ConnectionMode,
  perf: Partial<PerformanceSettings>,
): XrayConfig {
  return XrayConfigCompiler.compile(SERVER!, {
    logPath: '/tmp/xray.log',
    connectionMode: mode,
    performanceSettings: { ...DEFAULT_PERFORMANCE_SETTINGS, ...perf },
  });
}

const tunIn = (cfg: XrayConfig): XrayInbound =>
  cfg.inbounds!.find((inbound) => inbound.tag === 'tun-in')!;
const dnsOut = (cfg: XrayConfig) =>
  cfg.outbounds.find((outbound) => outbound.tag === 'dns-out')!;

describe('DNS protocol', () => {
  it('asks the resolvers over DoH or TCP and keeps their IPs for the TUN', () => {
    const doh = compile('tun', { remoteDnsTransport: 'https' });
    expect(doh.dns?.servers).toEqual([
      'https://1.1.1.1/dns-query',
      'https://1.0.0.1/dns-query',
    ]);
    expect(tunIn(doh).settings?.dns).toEqual(['1.1.1.1', '1.0.0.1']);
    expect(dnsOut(doh).settings).toMatchObject({
      rewriteNetwork: 'tcp',
      rewriteAddress: '1.1.1.1',
    });

    const tcp = compile('proxy', {
      remoteDnsTransport: 'tcp',
      remoteDnsPreset: 'quad9',
      remoteDnsServers: ['9.9.9.9', '149.112.112.112'],
    });
    expect(tcp.dns?.servers).toEqual([
      'tcp://9.9.9.9',
      'tcp://149.112.112.112',
    ]);
  });

  it('keeps plain UDP by default', () => {
    const cfg = compile('tun', {});
    expect(cfg.dns?.servers).toEqual(['1.1.1.1', '1.0.0.1']);
    expect(dnsOut(cfg).settings).toMatchObject({ rewriteNetwork: 'udp' });
  });
});

describe('FakeDNS', () => {
  it('answers TUN queries from the pool and sniffs fake IPs back', () => {
    const cfg = compile('tun', {
      fakeDns: true,
      remoteDnsTransport: 'https',
    });
    expect(cfg.dns?.servers).toEqual([
      'fakedns',
      'https://1.1.1.1/dns-query',
      'https://1.0.0.1/dns-query',
    ]);
    expect(cfg.fakedns).toEqual([{ ipPool: '198.18.0.0/15', poolSize: 65535 }]);
    expect(tunIn(cfg).sniffing?.destOverride).toEqual([
      'fakedns',
      'http',
      'tls',
      'quic',
    ]);
    // The TUN adapter still points the system at the real resolvers.
    expect(tunIn(cfg).settings?.dns).toEqual(['1.1.1.1', '1.0.0.1']);
  });

  it('adds the IPv6 pool when AAAA answers are allowed', () => {
    expect(
      compile('tun', { fakeDns: true, tunDnsQueryStrategy: 'UseIP' }).fakedns,
    ).toEqual([
      { ipPool: '198.18.0.0/15', poolSize: 65535 },
      { ipPool: 'fc00::/18', poolSize: 65535 },
    ]);
  });

  it('stays out of proxy mode, where apps send names to the proxy', () => {
    const cfg = compile('proxy', { fakeDns: true });
    expect(cfg.dns?.servers).toEqual(['1.1.1.1', '1.0.0.1']);
    expect(cfg.fakedns).toBeUndefined();
    for (const inbound of cfg.inbounds ?? []) {
      expect(inbound.sniffing?.destOverride ?? []).not.toContain('fakedns');
    }
  });

  it('normalizes both settings to their defaults', () => {
    expect(normalizePerformanceSettings({})).toMatchObject({
      remoteDnsTransport: 'udp',
      fakeDns: false,
    });
    expect(
      normalizePerformanceSettings({ remoteDnsTransport: 'tls', fakeDns: 1 }),
    ).toMatchObject({ remoteDnsTransport: 'udp', fakeDns: false });
  });
});
