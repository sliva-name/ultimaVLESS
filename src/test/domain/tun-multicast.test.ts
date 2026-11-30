import { describe, expect, it } from 'vitest';
import { parseDirectLinksFromText } from '@/main/services/subscription/linkParsing';
import { parseJsonConfigs } from '@/main/services/subscription/jsonParsing';
import { LOCAL_LINK_ONLY_IPS } from '@/main/services/configGenerator/tunMulticast';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import {
  DEFAULT_PERFORMANCE_SETTINGS,
  type ConnectionMode,
  type VlessConfig,
} from '@/shared/types';
import type { XrayOutbound } from '@/shared/xray-types';

const DROP = {
  action: 'block',
  ip: LOCAL_LINK_ONLY_IPS,
  delay: 0,
  logLevel: 'none',
};

const linkServer = (): VlessConfig =>
  parseDirectLinksFromText(
    'vless://3c1a510c-3862-4e0f-b007-786b0146fc14@nl.example.net:443?security=tls&type=tcp#L',
  )[0]!;

const jsonServer = (direct?: XrayOutbound): VlessConfig =>
  parseJsonConfigs([
    {
      remarks: 'J',
      outbounds: [
        {
          tag: 'proxy',
          protocol: 'vless',
          settings: {
            address: 'nl.example.net',
            port: 443,
            id: '3c1a510c-3862-4e0f-b007-786b0146fc14',
            encryption: 'none',
          },
          streamSettings: { network: 'tcp', security: 'tls' },
        },
        ...(direct ? [direct] : []),
      ],
    },
  ])[0]!;

function direct(server: VlessConfig, connectionMode: ConnectionMode) {
  const cfg = XrayConfigCompiler.compile(server, {
    logPath: '/tmp/xray.log',
    connectionMode,
    blockDnsLeaks: true,
    performanceSettings: DEFAULT_PERFORMANCE_SETTINGS,
  });
  return cfg.outbounds!.find((outbound) => outbound.tag === 'direct')!;
}

describe('TUN: direct ends multicast and broadcast flows at once', () => {
  it('refuses them in direct, for a link and for a JSON config', () => {
    for (const server of [linkServer(), jsonServer()]) {
      expect(direct(server, 'tun').settings).toEqual({ finalRules: [DROP] });
    }
  });

  it("puts it ahead of the subscription's own rules, once", () => {
    const own = { action: 'block', port: '25' };
    const { settings } = direct(
      jsonServer({
        tag: 'direct',
        protocol: 'freedom',
        settings: { domainStrategy: 'UseIP', finalRules: [own, { ...DROP }] },
      }),
      'tun',
    );
    expect(settings).toEqual({
      domainStrategy: 'UseIP',
      finalRules: [DROP, own],
    });
  });

  it('skips a direct that dials through another outbound', () => {
    const viaProxy = {
      tag: 'direct',
      protocol: 'freedom',
      settings: {},
      streamSettings: { sockopt: { dialerProxy: 'proxy' } },
    };
    expect(direct(jsonServer(viaProxy), 'tun').settings).toEqual({});
  });

  it('leaves the proxy mode alone: nothing reaches the local proxy that way', () => {
    for (const server of [linkServer(), jsonServer()]) {
      expect(direct(server, 'proxy').settings).toEqual({});
    }
  });
});
