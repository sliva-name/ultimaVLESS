import { describe, expect, it } from 'vitest';
import { parseDirectLinksFromText } from '@/main/services/subscription/linkParsing';
import { parseJsonConfigs } from '@/main/services/subscription/jsonParsing';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import { normalizePerformanceSettings } from '@/shared/performanceSettings';
import {
  DEFAULT_PERFORMANCE_SETTINGS,
  type ConnectionMode,
  type PerformanceSettings,
  type VlessConfig,
} from '@/shared/types';
import type { XrayConfig } from '@/shared/xray-types';
import { planAndroidRouting } from '../../../mobile/src/backend/androidConfig';

const UUID = '3c1a510c-3862-4e0f-b007-786b0146fc14';
const VLESS = parseDirectLinksFromText(
  `vless://${UUID}@srv.example.org:443?type=tcp&security=tls&sni=srv.example.org#S`,
)[0]!;

const SOCKET = {
  tcpMptcp: true,
  socketMark: 255,
  bindInterface: 'Ethernet 2',
} satisfies Partial<PerformanceSettings>;

function compile(
  server: VlessConfig,
  mode: ConnectionMode,
  perf: Partial<PerformanceSettings> = SOCKET,
): XrayConfig {
  return XrayConfigCompiler.compile(server, {
    logPath: '/tmp/xray.log',
    connectionMode: mode,
    performanceSettings: { ...DEFAULT_PERFORMANCE_SETTINGS, ...perf },
  });
}

const sockopt = (cfg: XrayConfig, tag: string) =>
  (
    cfg.outbounds.find((o) => o.tag === tag)?.streamSettings as
      { sockopt?: Record<string, unknown> } | undefined
  )?.sockopt;

describe('socket options', () => {
  it('binds proxy and direct to the interface in proxy mode, no mark', () => {
    const cfg = compile(VLESS, 'proxy');
    expect(sockopt(cfg, 'proxy')).toEqual({
      tcpFastOpen: true,
      tcpMptcp: true,
      interface: 'Ethernet 2',
    });
    // MPTCP only towards the server.
    expect(sockopt(cfg, 'direct')).toEqual({ interface: 'Ethernet 2' });
  });

  it('marks sockets in VPN mode and leaves binding to the TUN', () => {
    const cfg = compile(VLESS, 'tun');
    expect(sockopt(cfg, 'proxy')).toEqual({
      tcpFastOpen: true,
      tcpMptcp: true,
      mark: 255,
    });
    expect(sockopt(cfg, 'direct')).toEqual({ mark: 255 });
    // dns-out dials through the proxy and has no socket of its own.
    expect(sockopt(cfg, 'dns-out')).toEqual({ dialerProxy: 'proxy' });
  });

  it('adds nothing by default and skips WireGuard', () => {
    expect(sockopt(compile(VLESS, 'proxy', {}), 'direct')).toBeUndefined();
    const wg = parseDirectLinksFromText(
      'wireguard://YGUrNE8fxAViyfIa9fR9UAKCtszIreD96mOQDV_8A3M=@wg.example.net:51820?publickey=aG3yNfo1Dm1NNBv3TUhqcCPKYTE8B5n1zhNb7FCYTEU%3D&address=10.0.0.2%2F32',
    )[0]!;
    const cfg = compile(wg, 'proxy');
    expect(
      cfg.outbounds.find((o) => o.tag === 'proxy')?.streamSettings,
    ).toBeUndefined();
  });

  it("keeps a JSON config's own values", () => {
    const [json] = parseJsonConfigs([
      {
        remarks: 'J',
        outbounds: [
          {
            tag: 'proxy',
            protocol: 'socks',
            settings: { address: 'px.example.com', port: 1080 },
            streamSettings: { sockopt: { interface: 'wlan0', mark: 7 } },
          },
        ],
      },
    ]);
    expect(sockopt(compile(json!, 'tun'), 'proxy')).toEqual({
      interface: 'wlan0',
      mark: 7,
      tcpMptcp: true,
    });
  });

  it('normalizes the settings and Android forces them off', () => {
    expect(
      normalizePerformanceSettings({
        tcpMptcp: 'yes',
        socketMark: 1.5,
        bindInterface: 'bad\u0000name',
      }),
    ).toMatchObject({ tcpMptcp: false, socketMark: 0, bindInterface: '' });
    expect(
      normalizePerformanceSettings({ socketMark: 2 ** 40 }).socketMark,
    ).toBe(2147483647);
    const plan = planAndroidRouting(
      { ...DEFAULT_PERFORMANCE_SETTINGS, ...SOCKET },
      'tun',
    );
    expect(plan.performanceSettings).toMatchObject({
      tcpMptcp: false,
      socketMark: 0,
      bindInterface: '',
    });
  });
});
