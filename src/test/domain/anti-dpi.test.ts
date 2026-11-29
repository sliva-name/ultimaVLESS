import { describe, expect, it } from 'vitest';
import { parseDirectLinksFromText } from '@/main/services/subscription/linkParsing';
import { parseJsonConfigs } from '@/main/services/subscription/jsonParsing';
import { XrayConfigCompiler } from '@/main/services/XrayConfigCompiler';
import {
  normalizePerformanceSettings,
  performanceSettingsEqual,
} from '@/shared/performanceSettings';
import {
  DEFAULT_PERFORMANCE_SETTINGS,
  type PerformanceSettings,
  type VlessConfig,
} from '@/shared/types';
import type { XrayStreamSettings } from '@/shared/xray-types';

const UUID = '3c1a510c-3862-4e0f-b007-786b0146fc14';
const PBK = 'aG3yNfo1Dm1NNBv3TUhqcCPKYTE8B5n1zhNb7FCYTEU';
const fm = (value: unknown) => encodeURIComponent(JSON.stringify(value));

const STANDARD = {
  type: 'fragment',
  settings: { packets: 'tlshello', length: '100-200', delay: '10-20' },
};
const NOISE = {
  type: 'noise',
  settings: { noise: [{ rand: '10-20', delay: '10-16' }] },
};

function server(link: string): VlessConfig {
  const [parsed] = parseDirectLinksFromText(link);
  expect(parsed).toBeDefined();
  return parsed!;
}

function finalmask(
  config: VlessConfig,
  perf: Partial<PerformanceSettings>,
): Record<string, unknown> | undefined {
  const compiled = XrayConfigCompiler.compile(config, {
    logPath: '/tmp/xray.log',
    connectionMode: 'proxy',
    performanceSettings: { ...DEFAULT_PERFORMANCE_SETTINGS, ...perf },
  });
  const proxy = compiled.outbounds.find((o) => o.tag === 'proxy')!;
  return (proxy.streamSettings as XrayStreamSettings | undefined)?.finalmask as
    Record<string, unknown> | undefined;
}

describe('TLS fragmentation for every server', () => {
  const reality = `vless://${UUID}@nl.example.net:443?type=tcp&security=reality&sni=www.example.com&pbk=${PBK}&sid=ab#R`;

  it('adds a tlshello fragment over TCP with TLS or REALITY', () => {
    expect(finalmask(server(reality), { tlsFragment: 'standard' })).toEqual({
      tcp: [STANDARD],
    });
    expect(
      finalmask(
        server(
          `trojan://p@tj.example.com:443?type=ws&security=tls&sni=tj.example.com#W`,
        ),
        { tlsFragment: 'strong' },
      ),
    ).toEqual({
      tcp: [
        {
          type: 'fragment',
          settings: { packets: 'tlshello', length: '10-30', delay: '2-8' },
        },
      ],
    });
  });

  it('leaves out plain TCP, QUIC and servers off by default', () => {
    expect(finalmask(server(reality), {})).toBeUndefined();
    expect(
      finalmask(server('ss://YWVzLTI1Ni1nY206cGFzcw@ss.example.com:8388#S'), {
        tlsFragment: 'standard',
      }),
    ).toBeUndefined();
    expect(
      finalmask(
        server(
          `vless://${UUID}@cdn.example.org:443?type=xhttp&security=tls&sni=cdn.example.org&alpn=h3#H3`,
        ),
        { tlsFragment: 'standard' },
      ),
    ).toBeUndefined();
  });

  it("keeps the server's own fragment and its other masks", () => {
    const own = {
      tcp: [{ type: 'fragment', settings: { packets: '1-3', length: '5-9' } }],
    };
    expect(
      finalmask(server(`${reality.replace('#R', '')}&fm=${fm(own)}#R`), {
        tlsFragment: 'strong',
      }),
    ).toEqual(own);
    const header = { tcp: [{ type: 'header-custom', settings: {} }] };
    expect(
      finalmask(server(`${reality.replace('#R', '')}&fm=${fm(header)}#R`), {
        tlsFragment: 'standard',
      }),
    ).toEqual({ tcp: [...header.tcp, STANDARD] });
  });

  it('reaches JSON servers too', () => {
    const [json] = parseJsonConfigs([
      {
        remarks: 'J',
        outbounds: [
          {
            tag: 'proxy',
            protocol: 'vless',
            settings: {
              address: 'srv.example.org',
              port: 443,
              id: UUID,
              encryption: 'none',
            },
            streamSettings: {
              network: 'tcp',
              security: 'tls',
              tlsSettings: { serverName: 'srv.example.org' },
            },
          },
        ],
      },
    ]);
    expect(finalmask(json!, { tlsFragment: 'standard' })).toEqual({
      tcp: [STANDARD],
    });
  });
});

describe('UDP noise for every server', () => {
  it('adds noise to Hysteria2 before a dialing mask', () => {
    const hop = {
      udp: [
        {
          type: 'udphop',
          settings: { mode: 'perConnRemote', remotePorts: '1000-2000' },
        },
      ],
    };
    const masks = finalmask(
      server(
        `hy2://auth@hy.example.com:443?sni=hy.example.com&fm=${fm(hop)}#H`,
      ),
      { udpNoise: true },
    );
    expect(masks?.udp).toEqual([NOISE, ...hop.udp]);
  });

  it('adds noise to XHTTP over QUIC only, and keeps a server noise', () => {
    expect(
      finalmask(
        server(
          `vless://${UUID}@cdn.example.org:443?type=xhttp&security=tls&sni=cdn.example.org&alpn=h3#H3`,
        ),
        { udpNoise: true },
      ),
    ).toEqual({ udp: [NOISE] });
    expect(
      finalmask(
        server(
          `vless://${UUID}@cdn.example.org:443?type=xhttp&security=tls&sni=cdn.example.org#H2`,
        ),
        { udpNoise: true },
      ),
    ).toBeUndefined();
    const own = { udp: [{ type: 'noise', settings: { reset: '5-10' } }] };
    expect(
      finalmask(
        server(
          `hy2://auth@hy.example.com:443?sni=hy.example.com&fm=${fm(own)}#H`,
        ),
        { udpNoise: true },
      ),
    ).toEqual(own);
  });
});

describe('anti-DPI settings', () => {
  it('normalize to the defaults and count as changes', () => {
    expect(normalizePerformanceSettings({})).toMatchObject({
      tlsFragment: 'off',
      udpNoise: false,
    });
    expect(
      normalizePerformanceSettings({ tlsFragment: 'huge', udpNoise: 'yes' }),
    ).toMatchObject({ tlsFragment: 'off', udpNoise: false });
    expect(
      normalizePerformanceSettings({ tlsFragment: 'strong', udpNoise: true }),
    ).toMatchObject({ tlsFragment: 'strong', udpNoise: true });
    for (const change of [
      { tlsFragment: 'standard' as const },
      { udpNoise: true },
    ]) {
      expect(
        performanceSettingsEqual(DEFAULT_PERFORMANCE_SETTINGS, {
          ...DEFAULT_PERFORMANCE_SETTINGS,
          ...change,
        }),
      ).toBe(false);
    }
  });
});
