import { describe, expect, it } from 'vitest';
import { parseJsonConfigs } from '@/main/services/subscription/jsonParsing';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import { describeServer } from '@/renderer/components/servers/serverParts';
import {
  DEFAULT_PERFORMANCE_SETTINGS,
  type PerformanceSettings,
  type VlessConfig,
} from '@/shared/types';
import type { XrayOutbound } from '@/shared/xray-types';

const UUID = '3c1a510c-3862-4e0f-b007-786b0146fc14';
const ENC =
  'mlkem768x25519plus.native.0rtt.6AYGIeLkHdDSDiX1YmiRDl10id64y8PX-HKlJfUTP1Y';

function parse(outbound: Record<string, unknown>): VlessConfig {
  const [server] = parseJsonConfigs([{ remarks: 'J', outbounds: [outbound] }]);
  expect(server).toBeDefined();
  return server!;
}

function proxy(
  server: VlessConfig,
  perf: Partial<PerformanceSettings> = {},
): XrayOutbound {
  return XrayConfigCompiler.compile(server, {
    logPath: '/tmp/xray.log',
    connectionMode: 'proxy',
    performanceSettings: { ...DEFAULT_PERFORMANCE_SETTINGS, ...perf },
  }).outbounds.find((outbound) => outbound.tag === 'proxy')!;
}

const xdrive = (extra: Record<string, unknown> = {}) => ({
  tag: 'proxy',
  protocol: 'vless',
  settings: { address: 'xd.example.org', port: 443, id: UUID, encryption: ENC },
  streamSettings: {
    network: 'xdrive',
    xdriveSettings: { service: 'local', remoteFolder: '/srv/xd' },
  },
  ...extra,
});

describe('XDRIVE from JSON configs', () => {
  it('names the transport and keeps the config', () => {
    const server = parse(xdrive({ mux: { enabled: true, concurrency: 8 } }));
    expect(server.type).toBe('xdrive');
    expect(describeServer(server)).toBe('VLESS · XDRIVE');
    expect(proxy(server)).not.toHaveProperty('mux');
    expect(proxy(server).settings?.multiplex).toMatchObject({
      maxInnerConns: 8,
    });
  });

  it('turns Mux on, which XDRIVE needs, even with Mux off in the settings', () => {
    expect(
      proxy(parse(xdrive()), { muxEnabled: false }).settings?.multiplex,
    ).toEqual({
      maxInnerConns: 8,
      xudpMaxInnerConns: 16,
      xudpProxyUDP443: 'reject',
    });
    // Xray rejects "skip" on XDRIVE.
    expect(
      proxy(parse(xdrive()), { xudpProxyUDP443: 'skip' }).settings?.multiplex,
    ).toMatchObject({ xudpProxyUDP443: 'reject' });
  });
});

describe('MASQUE (Cloudflare WARP) from JSON configs', () => {
  it('passes the WARP profile through untouched', () => {
    const masque = {
      tag: 'proxy',
      protocol: 'masque',
      settings: { address: '162.159.198.1', port: 443 },
      streamSettings: {
        network: 'masque',
        security: 'tls',
        tlsSettings: {
          serverName: 'consumer-masque.cloudflareclient.com',
          alpn: ['h3'],
        },
        masqueSettings: {
          warp: {
            privateKey: 'priv',
            publicKey: 'pub',
            address: ['172.16.0.2/32'],
          },
        },
      },
    };
    const server = parse(masque);
    expect(server).toMatchObject({
      protocol: 'masque',
      address: '162.159.198.1',
      port: 443,
    });
    expect(describeServer(server)).toBe('MASQUE');
    expect(proxy(server, { muxEnabled: true, udpNoise: true })).toEqual(masque);
  });
});
