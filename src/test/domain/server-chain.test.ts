import { describe, expect, it } from 'vitest';
import { parseDirectLinksFromText } from '@/main/services/subscription/linkParsing';
import { parseJsonConfigs } from '@/main/services/subscription/jsonParsing';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import { buildDelayTestConfig } from '@/main/services/RealDelayService';
import {
  CHAIN_VIA_TAG,
  chainBlockReason,
  chainCandidates,
} from '@/main/services/configGenerator/chain';
import { chainChoiceError, describeChain } from '@/main/services/serverChain';
import {
  DEFAULT_PERFORMANCE_SETTINGS,
  type ConnectionMode,
  type VlessConfig,
} from '@/shared/types';
import type { XrayConfig } from '@/shared/xray-types';

const UUID = '3c1a510c-3862-4e0f-b007-786b0146fc14';
const PBK = 'aG3yNfo1Dm1NNBv3TUhqcCPKYTE8B5n1zhNb7FCYTEU';

function link(text: string): VlessConfig {
  const [server] = parseDirectLinksFromText(text);
  expect(server).toBeDefined();
  return server!;
}

const FIRST = link(
  `vless://${UUID}@first.example.net:443?type=tcp&security=reality&sni=www.example.com&pbk=${PBK}&sid=ab&flow=xtls-rprx-vision#First`,
);
const SECOND = link(
  `trojan://pass@second.example.org:443?type=ws&security=tls&sni=second.example.org&path=%2Fws#Second`,
);
const WG = link(
  `wireguard://YGUrNE8fxAViyfIa9fR9UAKCtszIreD96mOQDV_8A3M=@wg.example.net:51820?publickey=${PBK}%3D&address=10.0.0.2%2F32#WG`,
);

function compile(
  server: VlessConfig,
  via: VlessConfig | undefined,
  mode: ConnectionMode = 'proxy',
  perf = DEFAULT_PERFORMANCE_SETTINGS,
): XrayConfig {
  return XrayConfigCompiler.compile(server, {
    logPath: '/tmp/xray.log',
    connectionMode: mode,
    performanceSettings: perf,
    via,
  });
}

const outbound = (cfg: XrayConfig, tag: string) =>
  cfg.outbounds.find((entry) => entry.tag === tag);

describe('proxy chains', () => {
  it("dials the second server through the first one's tunnel", () => {
    const cfg = compile(SECOND, FIRST, 'proxy', {
      ...DEFAULT_PERFORMANCE_SETTINGS,
      bindInterface: 'Ethernet 2',
    });
    expect(cfg.outbounds.map((entry) => entry.tag)).toEqual([
      'proxy',
      CHAIN_VIA_TAG,
      'direct',
      'block',
    ]);
    const second = outbound(cfg, 'proxy')!;
    expect(second.protocol).toBe('trojan');
    // No socket of its own: only the dialer remains.
    expect((second.streamSettings as { sockopt?: unknown }).sockopt).toEqual({
      dialerProxy: CHAIN_VIA_TAG,
    });
    const first = outbound(cfg, CHAIN_VIA_TAG)!;
    expect(first).toMatchObject({
      protocol: 'vless',
      settings: { address: 'first.example.net', flow: 'xtls-rprx-vision' },
      streamSettings: {
        security: 'reality',
        sockopt: { tcpFastOpen: true, interface: 'Ethernet 2' },
      },
    });
    // Routing, DNS and the counters still address the second server.
    expect(
      cfg.routing?.rules?.some((rule) => rule.outboundTag === CHAIN_VIA_TAG),
    ).toBe(false);
  });

  it("brings the first server's own dialers along, renamed", () => {
    const [json] = parseJsonConfigs([
      {
        remarks: 'Frag',
        outbounds: [
          {
            tag: 'proxy',
            protocol: 'vless',
            settings: {
              address: 'first.example.net',
              port: 443,
              id: UUID,
              encryption: 'none',
            },
            streamSettings: {
              network: 'tcp',
              security: 'tls',
              tlsSettings: { serverName: 'first.example.net' },
              sockopt: { dialerProxy: 'frag' },
            },
          },
          { tag: 'frag', protocol: 'freedom', settings: {} },
        ],
      },
    ]);
    const cfg = compile(SECOND, json!);
    expect(
      (outbound(cfg, CHAIN_VIA_TAG)!.streamSettings as { sockopt: unknown })
        .sockopt,
    ).toMatchObject({ dialerProxy: `${CHAIN_VIA_TAG}-frag` });
    expect(outbound(cfg, `${CHAIN_VIA_TAG}-frag`)?.protocol).toBe('freedom');
  });

  it('works in VPN mode and for the delay test', () => {
    const tun = compile(SECOND, FIRST, 'tun');
    expect(outbound(tun, CHAIN_VIA_TAG)?.protocol).toBe('vless');
    expect(outbound(tun, 'dns-out')).toBeDefined();
    const delay = buildDelayTestConfig(
      SECOND,
      { port: 21900, user: 'u', pass: 'p' },
      DEFAULT_PERFORMANCE_SETTINGS,
      FIRST,
    );
    expect(outbound(delay, CHAIN_VIA_TAG)?.protocol).toBe('vless');
    expect(compile(SECOND, undefined).outbounds.map((o) => o.tag)).toEqual([
      'proxy',
      'direct',
      'block',
    ]);
  });

  it('refuses WireGuard as the second server, but takes it as the first', () => {
    expect(() => compile(WG, FIRST)).toThrow(/WireGuard/);
    expect(outbound(compile(SECOND, WG), CHAIN_VIA_TAG)?.protocol).toBe(
      'wireguard',
    );
  });
});

describe('chain rules', () => {
  const servers = [FIRST, SECOND, WG];

  it('offers every server that goes directly, not itself', () => {
    const chains = { [SECOND.uuid]: FIRST.uuid };
    expect(chainCandidates(FIRST, servers, chains).map((s) => s.name)).toEqual([
      'WG',
    ]);
    expect(chainCandidates(WG, servers, {}).map((s) => s.name)).toEqual([
      'First',
      'Second',
    ]);
  });

  it('explains why a server cannot go through another', () => {
    const chains = { [SECOND.uuid]: FIRST.uuid };
    expect(chainBlockReason(WG, chains)).toBe('wireguard');
    expect(chainBlockReason(FIRST, chains)).toBe('usedAsVia');
    expect(chainBlockReason(SECOND, chains)).toBeUndefined();
    // The current first server stays among the choices, so the picker shows it.
    expect(describeChain(SECOND, servers, chains)).toEqual({
      viaId: FIRST.uuid,
      options: [
        { id: FIRST.uuid, name: 'First', protocol: 'VLESS' },
        { id: WG.uuid, name: 'WG', protocol: 'WireGuard' },
      ],
    });
    expect(describeChain(SECOND, [SECOND], chains)).toMatchObject({
      viaId: FIRST.uuid,
      viaMissing: true,
      options: [],
    });
  });

  it('checks a new choice', () => {
    expect(chainChoiceError(SECOND, FIRST.uuid, servers, {})).toBeNull();
    expect(chainChoiceError(SECOND, null, servers, {})).toBeNull();
    expect(chainChoiceError(SECOND, SECOND.uuid, servers, {})).toMatch(
      /cannot be the first/,
    );
    expect(chainChoiceError(WG, FIRST.uuid, servers, {})).toMatch(/wireguard/);
    // A third server would make a chain of three.
    expect(
      chainChoiceError(FIRST, WG.uuid, servers, { [SECOND.uuid]: FIRST.uuid }),
    ).toMatch(/usedAsVia/);
  });
});
