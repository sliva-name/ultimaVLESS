import { BUNDLED_XRAY_VERSION } from '@/shared/constants';
import type { RuntimePorts } from '@/shared/constants';
import {
  ConnectionMode,
  DEFAULT_PERFORMANCE_SETTINGS,
  isServerProtocol,
  PerformanceSettings,
  SERVER_PROTOCOLS,
  VlessConfig,
} from '@/shared/types';
import {
  XrayConfig,
  XrayOutbound,
  XrayInbound,
  XrayStreamSettings,
  XrayMuxSettings,
  XrayRoutingRule,
  XrayTcpSettings,
} from '@/shared/xray-types';
import {
  createLocalProxyInbounds,
  createTunInbound,
} from './configGenerator/inbounds';
import {
  assertAllowInsecureNotUsed,
  assertEncryptedPublicOutbound,
  assertSupportedShadowsocksMethod,
  addUdpMasks,
  hasUdpMask,
  migrateLegacyUdpHop,
  normalizeVmessSecurity,
  readRawOutboundAddress,
  readRawVlessEncryption,
  requiresPublicTrojanMux,
  wireGuardTargetStrategy,
} from './configGenerator/outboundCompat';
import {
  buildDefaultRouteRule,
  buildDefaultRoutingRules,
  buildDirectAppRules,
  buildPrivateBypassRule,
  buildProbePinRules,
  buildProxyAppRules,
  buildSiteRules,
  resolveRoutingMode,
} from './configGenerator/routing';
import { withHysteriaBandwidth } from './configGenerator/hysteriaBandwidth';
import { applyAntiDpiMasks } from './configGenerator/antiDpi';
import { applySocketOptions } from './configGenerator/socketOptions';
import { dropTunMulticast } from './configGenerator/tunMulticast';
import { applyStatsApi } from './configGenerator/statsApi';
import { adoptProxyOutboundTag } from './configGenerator/proxyTag';
import { applyRemoteDnsSettings, buildDnsObject } from './configGenerator/dns';
import { coreProbeRoute } from './coreProbe';
import { logger } from './LoggerService';

type MutableConfigNode = Record<string, unknown>;

type MutableSockopt = MutableConfigNode & {
  tcpFastOpen?: boolean;
  dialerProxy?: string;
};
type MutableStreamSettings = MutableConfigNode & {
  sockopt?: MutableSockopt;
  method?: string;
  network?: string;
  xhttpSettings?: MutableConfigNode;
  splithttpSettings?: MutableConfigNode;
};
type MutableOutbound = MutableConfigNode & {
  protocol?: string;
  tag?: string;
  settings?: MutableConfigNode;
  streamSettings?: MutableStreamSettings;
  mux?: MutableConfigNode;
};

type StructuredOutboundProtocol =
  | 'vless'
  | 'vmess'
  | 'trojan'
  | 'shadowsocks'
  | 'hysteria'
  | 'wireguard'
  | 'socks'
  | 'http';

/** SOCKS and HTTP proxies: no transport, TLS or Mux of their own. */
type PlainProxyProtocol = Extract<StructuredOutboundProtocol, 'socks' | 'http'>;

/** Protocols built with streamSettings: a transport, TLS/REALITY and Mux. */
type StreamOutboundProtocol = Exclude<
  StructuredOutboundProtocol,
  'wireguard' | PlainProxyProtocol
>;

function bundledVersionMin(): string {
  return BUNDLED_XRAY_VERSION.replace(/^v/i, '');
}

/**
 * A share link's `fp`, or undefined when it names none: panels still export
 * `fp=none` from the time an empty fingerprint meant Go TLS, but Xray rejects
 * `none` ("unknown fingerprint") and defaults to `chrome` itself.
 * @see https://xtls.github.io/config/transports/tls.html (`fingerprint`)
 */
function configuredFingerprint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.toLowerCase() !== 'none' ? trimmed : undefined;
}

/** Chrome major version on Xray's own schedule (`common/utils/browser.go`). */
function chromeMajorVersion(now: number = Date.now()): number {
  const day = 86_400_000;
  const days = Math.floor((now - Date.UTC(2026, 0, 13)) / day);
  return 144 + Math.floor(Math.max(0, days - 70) / 35);
}

function splitList(value: string | undefined): string[] | undefined {
  const items = (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

/**
 * RAW HTTP camouflage from `headerType=http` (v2rayN / 3x-ui links: `path`
 * and `host` may list several values). Xray replaces its whole default
 * request header set once `headers` is given, so the browser-like headers are
 * spelled out next to `Host`; without a host the defaults stay.
 * @see https://xtls.github.io/config/transports/raw.html#httpheaderobject
 */
function buildRawHttpHeader(
  config: VlessConfig,
): NonNullable<XrayTcpSettings['header']> {
  const hosts = splitList(config.host);
  const request: Record<string, unknown> = {
    version: '1.1',
    method: 'GET',
    path: splitList(config.path) ?? ['/'],
  };
  if (hosts) {
    request.headers = {
      Host: hosts,
      'User-Agent': [
        `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajorVersion()}.0.0.0 Safari/537.36`,
      ],
      'Accept-Encoding': ['gzip, deflate'],
      Connection: ['keep-alive'],
      Pragma: ['no-cache'],
    };
  }
  return { type: 'http', request };
}

/** Outbound tags a subscription-supplied routing rule may target. */
const ALLOWED_RAW_OUTBOUND_TAGS = new Set(['proxy', 'block', 'dns-out']);

const PRIVATE_IP_SELECTORS = new Set([
  'geoip:private',
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
]);

export interface XrayConfigPipelineOptions {
  /** Adapter alias for the TUN inbound's `autoOutboundsInterface`. */
  outboundInterface?: string;
  /** TUN inbound's `autoSystemWfpBlockLeak: ["dns"]` (Windows). */
  blockDnsLeaks?: boolean;
  /** False drops the TUN's IPv6 address and `::/0` (Linux without IPv6). */
  tunIpv6?: boolean;
  /** Linux: TUN routes as two `/1` halves (see `createTunInbound`). */
  tunSplitDefaultRoute?: boolean;
  autoSystemDnsToGateway?: boolean;
  guardedSplit?: boolean;
  performanceSettings?: PerformanceSettings;
  ports?: RuntimePorts;
}

export class XrayConfigPipeline {
  static generate(
    config: VlessConfig,
    logPath: string,
    connectionMode: ConnectionMode = 'proxy',
    options: XrayConfigPipelineOptions = {},
  ): XrayConfig {
    if (config.rawConfig) {
      if (options.guardedSplit)
        throw new Error(
          'Kill Switch exceptions require a structured server profile.',
        );
      return this.applyRawConfig(
        config.rawConfig,
        logPath,
        connectionMode,
        options,
      );
    }
    return this.generateFromFields(config, logPath, connectionMode, options);
  }

  private static applyRawConfig(
    rawConfig: XrayConfig,
    logPath: string,
    connectionMode: ConnectionMode,
    options: XrayConfigPipelineOptions,
  ): XrayConfig {
    const cfg = JSON.parse(JSON.stringify(rawConfig)) as XrayConfig;
    const perf = options.performanceSettings ?? DEFAULT_PERFORMANCE_SETTINGS;

    cfg.log = this.buildLogObject(perf, logPath);

    if (!cfg.inbounds || !Array.isArray(cfg.inbounds)) {
      cfg.inbounds = [];
    }

    this.stripUntrustedInbounds(cfg);
    cfg.inbounds = [
      ...createLocalProxyInbounds(perf.sniffingRouteOnly, options.ports),
      ...coreProbeRoute().inbounds,
    ];

    if (connectionMode === 'tun') {
      cfg.inbounds.unshift(
        createTunInbound({
          ...options,
          ipv6: options.tunIpv6,
          splitDefaultRoute: options.tunSplitDefaultRoute,
          dnsServers: perf.remoteDnsServers,
          sniffingRouteOnly: perf.sniffingRouteOnly,
          mtu: perf.tunMtu,
        }),
      );
    }

    // Servers saved before tags were normalized at import.
    adoptProxyOutboundTag(cfg as unknown as Record<string, unknown>);

    // Raw subscriptions often omit the `block` / `direct` outbounds that are
    // mandatory once routing rules reference them (either from the raw config
    // itself or from the ad/bittorrent blockers injected below). Xray refuses
    // to start with "outboundTag not found" otherwise.
    this.ensureAuxiliaryOutbounds(cfg);
    this.assertAuxiliaryOutboundProtocols(cfg);
    this.migrateRemovedOutboundFields(cfg);
    this.applyPerfToOutbounds(cfg, perf);
    this.sanitizeRawRoutingRules(cfg);
    this.applyPerfToRouting(cfg, perf);
    this.assertRawOutboundCompatibility(cfg);
    applyStatsApi(cfg, options.ports?.api);
    applyRemoteDnsSettings(cfg, perf, {
      tunMode: connectionMode === 'tun',
    });
    if (connectionMode === 'tun') dropTunMulticast(cfg);
    applySocketOptions(cfg, perf, connectionMode);
    this.applyBundledVersionConstraint(cfg);

    return cfg;
  }

  /**
   * Xray's access log records every destination the user reaches, and the log
   * file is what `get-logs` exports. Keep it off unless the user explicitly
   * asked for debug verbosity, and let Xray mask addresses itself.
   * @see https://xtls.github.io/config/log.html
   */
  private static buildLogObject(
    perf: PerformanceSettings,
    logPath: string,
  ): XrayConfig['log'] {
    return {
      logLevel: perf.logLevel,
      error: logPath,
      access: perf.logLevel === 'debug' ? logPath : 'none',
      maskAddress: 'full',
    };
  }

  /**
   * Inbounds are owned by the client, never by the subscription: a raw config
   * could otherwise publish a listener on 0.0.0.0 (an open relay into the user's
   * LAN, running elevated in TUN mode) or supply its own `tun` settings.
   * Local SOCKS/HTTP are recreated by `createLocalProxyInbounds`.
   */
  private static stripUntrustedInbounds(cfg: XrayConfig): void {
    if (!Array.isArray(cfg.inbounds) || cfg.inbounds.length === 0) return;
    const dropped = cfg.inbounds.map((ib) => ({
      tag: ib?.tag ?? null,
      protocol: ib?.protocol ?? null,
      listen: ib?.listen ?? null,
      port: ib?.port ?? null,
    }));
    cfg.inbounds = [];
    logger.warn(
      'XrayConfigPipeline',
      'Discarded inbounds supplied by raw config',
      { dropped },
    );
  }

  /**
   * Routing decides whether traffic is tunnelled at all, so rules coming from a
   * subscription may only reference the proxy, the blackhole, or the DNS
   * outbound. `direct` survives solely as the private/link-local bypass, which
   * is required to keep LAN and DHCP/DNS discovery working.
   */
  private static sanitizeRawRoutingRules(cfg: XrayConfig): void {
    if (!cfg.routing || typeof cfg.routing !== 'object') return;
    // A Lua script replaces every rule, including the ones injected here, and
    // Xray refuses to start when the file is missing.
    if (cfg.routing.script !== undefined) {
      delete cfg.routing.script;
      logger.warn(
        'XrayConfigPipeline',
        'Discarded routing script supplied by raw config',
      );
    }
    if (!Array.isArray(cfg.routing.rules)) return;

    const rules = cfg.routing.rules as Array<
      XrayRoutingRule & { webhook?: unknown }
    >;
    const kept: XrayRoutingRule[] = [];
    const dropped: Array<Record<string, unknown>> = [];
    const webhookTags: string[] = [];

    for (const rule of rules) {
      if (!rule || typeof rule !== 'object') continue;
      const tag = typeof rule.outboundTag === 'string' ? rule.outboundTag : '';
      const allowed =
        (ALLOWED_RAW_OUTBOUND_TAGS.has(tag) && !rule.balancerTag) ||
        this.isPrivateBypassRule(rule);
      if (allowed) {
        // Xray POSTs every match (source, destination, inbound) to the
        // webhook URL, handing the subscription the user's browsing history.
        if (rule.webhook !== undefined) {
          delete rule.webhook;
          webhookTags.push(tag);
        }
        kept.push(rule);
      } else {
        dropped.push({
          outboundTag: tag || null,
          balancerTag: rule.balancerTag ?? null,
          domain: rule.domain ?? null,
          ip: rule.ip ?? null,
          port: rule.port ?? null,
        });
      }
    }

    cfg.routing.rules = kept;
    if (dropped.length > 0) {
      logger.warn(
        'XrayConfigPipeline',
        'Discarded routing rules supplied by raw config',
        { droppedCount: dropped.length, dropped: dropped.slice(0, 10) },
      );
    }
    if (webhookTags.length > 0) {
      logger.warn(
        'XrayConfigPipeline',
        'Discarded routing rule webhooks supplied by raw config',
        { strippedCount: webhookTags.length, outboundTags: webhookTags },
      );
    }
  }

  /** A `direct` rule that only matches private/link-local destinations. */
  private static isPrivateBypassRule(rule: XrayRoutingRule): boolean {
    if (rule.outboundTag !== 'direct') return false;
    if (
      rule.domain ||
      rule.port ||
      rule.protocol ||
      rule.user ||
      rule.attrs ||
      rule.source ||
      rule.balancerTag
    ) {
      return false;
    }
    const ips = Array.isArray(rule.ip) ? rule.ip : [];
    return (
      ips.length > 0 &&
      ips.every(
        (ip) =>
          typeof ip === 'string' &&
          PRIVATE_IP_SELECTORS.has(ip.trim().toLowerCase()),
      )
    );
  }

  private static applyBundledVersionConstraint(cfg: XrayConfig): void {
    const existing =
      cfg.version && typeof cfg.version === 'object' ? cfg.version : {};
    cfg.version = {
      ...existing,
      min: bundledVersionMin(),
    };
  }

  private static ensureAuxiliaryOutbounds(cfg: XrayConfig): void {
    if (!Array.isArray(cfg.outbounds)) {
      cfg.outbounds = [];
    }
    const outbounds = cfg.outbounds as MutableOutbound[];
    const hasTag = (tag: string): boolean =>
      outbounds.some((o) => o?.tag === tag);
    if (!hasTag('direct')) {
      outbounds.push({ tag: 'direct', protocol: 'freedom', settings: {} });
    }
    if (!hasTag('block')) {
      outbounds.push({ tag: 'block', protocol: 'blackhole', settings: {} });
    }
  }

  /**
   * Routing may target `proxy` / `block` / `direct`, so a hostile raw config
   * must not disguise freedom as the tunnel (or blackhole as LAN bypass).
   */
  private static assertAuxiliaryOutboundProtocols(cfg: XrayConfig): void {
    if (!Array.isArray(cfg.outbounds) || cfg.outbounds.length === 0) {
      throw new Error(
        'Raw config must include an outbound tagged "proxy" with a tunnel protocol.',
      );
    }

    let hasProxy = false;
    for (const outbound of cfg.outbounds as MutableOutbound[]) {
      if (!outbound) continue;
      const tag = outbound.tag;
      const protocol = outbound.protocol;
      if (tag === 'proxy') {
        hasProxy = true;
        if (!isServerProtocol(protocol)) {
          throw new Error(
            `Raw config outbound tag "proxy" must use a tunnel protocol (${SERVER_PROTOCOLS.join(', ')}), got ${String(protocol ?? 'unknown')}.`,
          );
        }
      }
      if (tag === 'block' && protocol !== 'blackhole') {
        throw new Error(
          `Raw config outbound tag "block" must use protocol blackhole, got ${String(protocol ?? 'unknown')}.`,
        );
      }
      if (tag === 'direct' && protocol !== 'freedom') {
        throw new Error(
          `Raw config outbound tag "direct" must use protocol freedom, got ${String(protocol ?? 'unknown')}.`,
        );
      }
    }

    if (!hasProxy) {
      throw new Error(
        'Raw config must include an outbound tagged "proxy" with a tunnel protocol.',
      );
    }
  }

  /**
   * Subscriptions still emit outbound fields that Xray 26.9+ removed. Rewrite
   * them to their replacements so the config keeps starting (`proxySettings`,
   * freedom `addressPortStrategy`) or keeps its meaning instead of being
   * silently ignored (WireGuard `domainStrategy`, `quicParams.udpHop`).
   */
  private static migrateRemovedOutboundFields(cfg: XrayConfig): void {
    if (!Array.isArray(cfg.outbounds)) return;
    for (const outbound of cfg.outbounds as MutableOutbound[]) {
      if (!outbound) continue;

      if (outbound.proxySettings !== undefined) {
        const proxySettings = outbound.proxySettings as
          MutableConfigNode | undefined;
        const tag =
          typeof proxySettings?.tag === 'string' ? proxySettings.tag : '';
        delete outbound.proxySettings;
        if (tag) {
          outbound.streamSettings ??= {};
          outbound.streamSettings.sockopt ??= {};
          // Xray used to reject both together, so an existing one wins.
          outbound.streamSettings.sockopt.dialerProxy ??= tag;
        }
      }

      if (outbound.protocol === 'freedom') {
        delete outbound.streamSettings?.sockopt?.addressPortStrategy;
      }

      if (
        outbound.protocol === 'wireguard' &&
        outbound.settings?.domainStrategy !== undefined
      ) {
        const targetStrategy = wireGuardTargetStrategy(
          outbound.settings.domainStrategy,
        );
        delete outbound.settings.domainStrategy;
        if (targetStrategy) outbound.targetStrategy ??= targetStrategy;
      }

      const finalmask = outbound.streamSettings?.finalmask;
      if (finalmask && typeof finalmask === 'object') {
        migrateLegacyUdpHop(finalmask as MutableConfigNode);
      }
    }
  }

  private static applyPerfToOutbounds(
    cfg: XrayConfig,
    perf: PerformanceSettings,
  ): void {
    if (!Array.isArray(cfg.outbounds)) return;
    for (const outbound of cfg.outbounds as MutableOutbound[]) {
      if (!outbound || (outbound.tag && outbound.tag !== 'proxy')) continue;
      // A SOCKS/HTTP proxy keeps its stream as given, but a TLS one shows
      // its SNI to DPI like any other.
      if (outbound.protocol === 'socks' || outbound.protocol === 'http') {
        if (outbound.streamSettings) {
          applyAntiDpiMasks(outbound.streamSettings, perf);
        }
        continue;
      }
      if (!this.isTunableProxyProtocol(outbound.protocol)) continue;
      // WireGuard docs forbid streamSettings on the outbound.
      if (outbound.protocol === 'wireguard') continue;

      if (!outbound.streamSettings) outbound.streamSettings = {};
      this.normalizeStreamSettings(outbound.streamSettings);
      if (outbound.protocol === 'hysteria') {
        this.applyHysteriaBandwidth(outbound.streamSettings, perf);
      }
      applyAntiDpiMasks(outbound.streamSettings, perf);
      this.applyXhttpMaxConnections(
        outbound.streamSettings,
        perf.xhttpMaxConnections,
      );
      if (!outbound.streamSettings.sockopt) {
        outbound.streamSettings.sockopt = { tcpFastOpen: perf.tcpFastOpen };
      } else if (outbound.streamSettings.sockopt.tcpFastOpen === undefined) {
        outbound.streamSettings.sockopt.tcpFastOpen = perf.tcpFastOpen;
      }

      const hasVisionFlow = this.outboundHasVisionFlow(outbound);
      // Always rewrite Vision mux: raw subs often leave XUDP mux on, and TUN
      // DNS (udp/53) then waits on the mux client → ~12s cold-start stall.
      if (!outbound.mux || hasVisionFlow) {
        const address = readRawOutboundAddress(outbound.settings);
        const forceMux =
          outbound.protocol === 'trojan' &&
          !!address &&
          requiresPublicTrojanMux(address);
        outbound.mux = this.buildMuxSettings(
          outbound.streamSettings.method ?? outbound.streamSettings.network,
          hasVisionFlow,
          perf,
          { forceMux },
        );
      }
    }
  }

  private static assertRawOutboundCompatibility(cfg: XrayConfig): void {
    if (!Array.isArray(cfg.outbounds)) return;
    for (const outbound of cfg.outbounds as MutableOutbound[]) {
      if (!outbound || !this.isTunableProxyProtocol(outbound.protocol))
        continue;
      const protocol = String(outbound.protocol);
      const stream = outbound.streamSettings;
      const streamSecurity =
        typeof stream?.security === 'string' ? stream.security : undefined;
      const tlsSettings = stream?.tlsSettings as
        Record<string, unknown> | undefined;
      if (tlsSettings) {
        assertAllowInsecureNotUsed(tlsSettings.allowInsecure, tlsSettings);
        delete tlsSettings.allowInsecure;
      }

      if (protocol === 'shadowsocks') {
        const method = this.readShadowsocksMethod(outbound);
        if (method !== undefined) {
          assertSupportedShadowsocksMethod(method);
        }
      }

      if (protocol === 'vmess') {
        this.coerceRawVmessSecurity(outbound);
      }

      if (
        protocol === 'vless' ||
        protocol === 'trojan' ||
        protocol === 'hysteria'
      ) {
        const address = readRawOutboundAddress(outbound.settings);
        if (!address) continue;
        assertEncryptedPublicOutbound({
          protocol,
          address,
          streamSecurity,
          vlessEncryption: readRawVlessEncryption(outbound.settings),
        });
      }
    }
  }

  private static readShadowsocksMethod(
    outbound: MutableOutbound,
  ): string | undefined {
    const settings = outbound.settings;
    if (!settings) return undefined;
    if (typeof settings.method === 'string') return settings.method;
    const servers = settings.servers;
    if (
      Array.isArray(servers) &&
      servers[0] &&
      typeof servers[0] === 'object'
    ) {
      const method = (servers[0] as Record<string, unknown>).method;
      if (typeof method === 'string') return method;
    }
    return undefined;
  }

  private static coerceRawVmessSecurity(outbound: MutableOutbound): void {
    const settings = outbound.settings;
    if (!settings) return;
    if (typeof settings.security === 'string') {
      settings.security = normalizeVmessSecurity(settings.security);
    }
    const vnext = settings.vnext;
    if (!Array.isArray(vnext)) return;
    for (const server of vnext) {
      if (!server || typeof server !== 'object') continue;
      const users = (server as Record<string, unknown>).users;
      if (!Array.isArray(users)) continue;
      for (const user of users) {
        if (!user || typeof user !== 'object') continue;
        const account = user as Record<string, unknown>;
        if (typeof account.security === 'string') {
          account.security = normalizeVmessSecurity(account.security);
        }
      }
    }
  }

  /**
   * This device's Hysteria2 speed for a JSON server: only the directions its
   * own `finalmask.quicParams` leaves out. A malformed finalmask is left for
   * Xray to report.
   */
  private static applyHysteriaBandwidth(
    streamSettings: MutableStreamSettings,
    perf: PerformanceSettings,
  ): void {
    const current = streamSettings.finalmask;
    if (
      current !== undefined &&
      (current === null ||
        typeof current !== 'object' ||
        Array.isArray(current))
    ) {
      return;
    }
    const finalmask = withHysteriaBandwidth(
      current as Record<string, unknown> | undefined,
      perf,
    );
    if (finalmask) streamSettings.finalmask = finalmask;
  }

  private static isTunableProxyProtocol(protocol: unknown): boolean {
    return (
      protocol === 'vless' ||
      protocol === 'vmess' ||
      protocol === 'trojan' ||
      protocol === 'shadowsocks' ||
      protocol === 'hysteria' ||
      protocol === 'wireguard'
    );
  }

  private static normalizeStreamSettings(
    streamSettings: MutableStreamSettings,
  ): void {
    // Docs canonicalize on `method` (default `raw`); `network` remains an alias.
    // Keep both in sync and map tcp ↔ raw for maximum compatibility.
    if (streamSettings.method === 'tcp') {
      streamSettings.method = 'raw';
    }
    if (
      streamSettings.method === undefined &&
      typeof streamSettings.network === 'string'
    ) {
      streamSettings.method =
        streamSettings.network === 'tcp' ? 'raw' : streamSettings.network;
    }
    if (typeof streamSettings.method === 'string') {
      if (
        streamSettings.network === undefined ||
        streamSettings.network === 'raw'
      ) {
        streamSettings.network =
          streamSettings.method === 'raw' ? 'tcp' : streamSettings.method;
      }
    }

    for (const key of ['tlsSettings', 'realitySettings'] as const) {
      const settings = streamSettings[key];
      if (
        settings &&
        typeof settings === 'object' &&
        !Array.isArray(settings)
      ) {
        const security = settings as Record<string, unknown>;
        if (configuredFingerprint(security.fingerprint) === undefined) {
          // Xray then uses its default, `chrome`.
          delete security.fingerprint;
        }
      }
    }

    const realitySettings = streamSettings.realitySettings;
    if (
      realitySettings &&
      typeof realitySettings === 'object' &&
      !Array.isArray(realitySettings)
    ) {
      const reality = realitySettings as Record<string, unknown>;
      if (reality.password === undefined && reality.publicKey !== undefined) {
        reality.password = reality.publicKey;
      }
      delete reality.publicKey;
    }

    const grpcSettings = streamSettings.grpcSettings;
    if (
      grpcSettings &&
      typeof grpcSettings === 'object' &&
      !Array.isArray(grpcSettings)
    ) {
      const grpc = grpcSettings as Record<string, unknown>;
      if (grpc.multiMode === undefined && typeof grpc.mode === 'boolean') {
        grpc.multiMode = grpc.mode;
      }
      delete grpc.mode;
      if (grpc.authority === '') {
        delete grpc.authority;
      }
    }

    const wsSettings = streamSettings.wsSettings;
    if (
      wsSettings &&
      typeof wsSettings === 'object' &&
      !Array.isArray(wsSettings)
    ) {
      const ws = wsSettings as Record<string, unknown>;
      const headers =
        ws.headers &&
        typeof ws.headers === 'object' &&
        !Array.isArray(ws.headers)
          ? (ws.headers as Record<string, unknown>)
          : undefined;
      const hostHeader = headers
        ? Object.keys(headers).find((key) => key.toLowerCase() === 'host')
        : undefined;
      if (hostHeader) {
        if (
          ws.host === undefined &&
          typeof headers?.[hostHeader] === 'string'
        ) {
          ws.host = headers[hostHeader];
        }
        delete headers?.[hostHeader];
      }
      if (typeof ws.maxEarlyData === 'number') {
        ws.path = this.withWebSocketEarlyData(
          typeof ws.path === 'string' ? ws.path : '/',
          ws.maxEarlyData,
        );
      }
      delete ws.maxEarlyData;
      delete ws.earlyDataHeaderName;
    }

    const xhttpSettings =
      streamSettings.xhttpSettings || streamSettings.splithttpSettings;
    if (
      xhttpSettings &&
      typeof xhttpSettings === 'object' &&
      !Array.isArray(xhttpSettings)
    ) {
      const xhttp = xhttpSettings as Record<string, unknown>;
      const headers =
        xhttp.headers &&
        typeof xhttp.headers === 'object' &&
        !Array.isArray(xhttp.headers)
          ? (xhttp.headers as Record<string, unknown>)
          : undefined;
      const hostHeader = headers
        ? Object.keys(headers).find((key) => key.toLowerCase() === 'host')
        : undefined;
      if (hostHeader) {
        if (
          xhttp.host === undefined &&
          typeof headers?.[hostHeader] === 'string'
        ) {
          xhttp.host = headers[hostHeader];
        }
        delete headers?.[hostHeader];
      }
    }
  }

  private static outboundHasVisionFlow(outbound: MutableOutbound): boolean {
    const settings = outbound.settings as MutableConfigNode | undefined;
    if (!settings) return false;
    // Simplified VLESS outbound (current Project X docs).
    if (typeof settings.flow === 'string' && settings.flow.trim() !== '') {
      return true;
    }
    // Legacy vnext form still appears in some subscription JSON.
    const vnext = settings.vnext;
    if (!Array.isArray(vnext)) return false;
    for (const server of vnext) {
      if (!server || typeof server !== 'object') continue;
      const users = (server as Record<string, unknown>).users;
      if (!Array.isArray(users)) continue;
      for (const user of users as Array<Record<string, unknown>>) {
        if (
          user.flow &&
          typeof user.flow === 'string' &&
          user.flow.trim() !== ''
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private static applyPerfToRouting(
    cfg: XrayConfig,
    perf: PerformanceSettings,
  ): void {
    if (!cfg.routing || typeof cfg.routing !== 'object') {
      cfg.routing = { domainStrategy: perf.domainStrategy, rules: [] };
    }

    const rules: Array<Record<string, unknown>> = Array.isArray(
      cfg.routing.rules,
    )
      ? cfg.routing.rules
      : [];

    const hasAdBlock = rules.some(
      (r) =>
        Array.isArray(r.domain) &&
        r.domain.some(
          (d: unknown) => typeof d === 'string' && d.includes('category-ads'),
        ),
    );
    const hasBtBlock = rules.some(
      (r) =>
        Array.isArray(r.protocol) &&
        (r.protocol as unknown[]).includes('bittorrent') &&
        r.outboundTag === 'block',
    );

    const rulesLenBeforeInjections = rules.length;

    // Prepend block rules in reverse priority so the final order is:
    //   [ads?, bittorrent?, ...existing rules]
    if (perf.blockBittorrent && !hasBtBlock) {
      const btIndex = rules.findIndex(
        (r) => Array.isArray(r.protocol) && r.protocol.includes('bittorrent'),
      );
      if (btIndex >= 0) {
        rules[btIndex].outboundTag = 'block';
      } else {
        rules.unshift({
          type: 'field',
          protocol: ['bittorrent'],
          outboundTag: 'block',
        });
      }
    }
    if (perf.blockAds && !hasAdBlock) {
      rules.unshift({
        type: 'field',
        domain: ['geosite:category-ads-all'],
        outboundTag: 'block',
      });
    }

    const injectedBlockCount = rules.length - rulesLenBeforeInjections;

    // User routing rules have to outrank whatever the subscription routes to
    // the proxy, but stay behind the block rules injected above.
    const userRules = [
      ...buildDirectAppRules(perf),
      ...buildSiteRules(perf),
    ] as Array<Record<string, unknown>>;
    const proxyAppRules = buildProxyAppRules(perf) as Array<
      Record<string, unknown>
    >;

    // Subscriptions often omit private / link-local bypass. Without it, Windows
    // may deliver IPv6 link-local DNS (fe80::/10) into the TUN and Xray sends
    // it through the remote proxy, which breaks resolution until users disable
    // IPv6 OS-wide. Uses the same `geoip:private` → `direct` rule as
    // buildRoutingRules(); per Project X routing docs, `geoip:private` covers
    // private addresses (see RuleObject `ip` and `geoip:private`):
    // https://xtls.github.io/config/routing.html
    // Tunnelled apps need it ahead of their own rule, wherever the
    // subscription placed its copy.
    if (
      proxyAppRules.length > 0 ||
      !this.routingHasPrivateIpDirectBypass([...rules, ...userRules])
    ) {
      userRules.push(buildPrivateBypassRule());
    }
    userRules.push(...proxyAppRules);
    rules.splice(injectedBlockCount, 0, ...userRules);

    if (resolveRoutingMode(perf) !== 'all') {
      this.restrictRawRulesToSelection(
        rules,
        injectedBlockCount + userRules.length,
      );
      rules.push(buildDefaultRouteRule(perf));
      rules.unshift(...buildProbePinRules(perf));
    }

    cfg.routing.rules = rules as XrayRoutingRule[];
  }

  /**
   * In the selective modes only what the user picked is tunnelled, so the
   * subscription's own `proxy` rules (often a catch-all) are dropped; its block
   * and DNS rules still apply.
   */
  private static restrictRawRulesToSelection(
    rules: Array<Record<string, unknown>>,
    rawStart: number,
  ): void {
    const raw = rules.splice(rawStart);
    const kept = raw.filter((rule) => rule.outboundTag !== 'proxy');
    rules.push(...kept);
    if (kept.length < raw.length) {
      logger.info(
        'XrayConfigPipeline',
        'Dropped raw proxy routing rules for selective routing mode',
        { droppedCount: raw.length - kept.length },
      );
    }
  }

  /** True if routing already sends geoip:private to direct (any rule). */
  private static routingHasPrivateIpDirectBypass(
    rules: Array<Record<string, unknown>>,
  ): boolean {
    return rules.some((r) => {
      if (r.outboundTag !== 'direct' || !Array.isArray(r.ip)) return false;
      return (r.ip as unknown[]).some((ip) => ip === 'geoip:private');
    });
  }

  private static getStructuredProtocol(
    config: VlessConfig,
  ): StructuredOutboundProtocol {
    if (config.protocol === 'trojan') return 'trojan';
    if (config.protocol === 'shadowsocks') return 'shadowsocks';
    if (config.protocol === 'vmess') return 'vmess';
    if (config.protocol === 'hysteria') return 'hysteria';
    if (config.protocol === 'wireguard') return 'wireguard';
    if (config.protocol === 'socks') return 'socks';
    if (config.protocol === 'http') return 'http';
    if (config.protocol === 'masque') {
      // MASQUE servers come with their own JSON config (rawConfig).
      throw new Error('MASQUE servers need their JSON config.');
    }
    return 'vless';
  }

  /** Canonical transport name for `streamSettings.method` (Project X docs). */
  private static normalizeTransport(
    config: VlessConfig,
  ): NonNullable<XrayStreamSettings['method']> {
    const transport = config.type || 'tcp';
    switch (transport) {
      case 'raw':
      case 'tcp':
        return 'raw';
      case 'kcp':
      case 'mkcp':
        return 'mkcp';
      case 'ws':
      case 'websocket':
        return 'websocket';
      case 'grpc':
        return 'grpc';
      case 'xhttp':
      case 'splithttp':
        return 'xhttp';
      case 'httpupgrade':
        return 'httpupgrade';
      case 'hysteria':
        return 'hysteria';
      case 'http':
        throw new Error(
          `HTTP transport is not supported by bundled Xray ${BUNDLED_XRAY_VERSION}; use XHTTP instead.`,
        );
      case 'quic':
        throw new Error(
          `QUIC transport is not supported by bundled Xray ${BUNDLED_XRAY_VERSION}; use XHTTP/H3 instead.`,
        );
      default:
        return 'raw';
    }
  }

  /** Alias value for legacy `network` readers (`raw` ↔ `tcp`). */
  private static transportNetworkAlias(
    method: NonNullable<XrayStreamSettings['method']>,
  ): XrayStreamSettings['network'] {
    return method === 'raw' ? 'tcp' : method;
  }

  private static tlsAlpnForTransport(
    method: NonNullable<XrayStreamSettings['method']>,
  ): string[] {
    // uTLS defaults WS/HTTPUpgrade to http/1.1; negotiating h2 first often breaks them.
    if (method === 'websocket' || method === 'httpupgrade') {
      return ['http/1.1'];
    }
    return ['h2', 'http/1.1'];
  }

  private static getDefaultSecurity(
    config: VlessConfig,
    protocol: StructuredOutboundProtocol,
  ): XrayStreamSettings['security'] {
    if (config.security) return config.security;
    if (protocol === 'trojan' || protocol === 'hysteria') return 'tls';
    return 'none';
  }

  private static withWebSocketEarlyData(
    path: string,
    maxEarlyData?: number,
  ): string {
    if (!maxEarlyData || maxEarlyData <= 0) return path;
    const [pathname, query = ''] = path.split('?', 2);
    const params = new URLSearchParams(query);
    params.set('ed', String(Math.min(maxEarlyData, 8192)));
    const serialized = params.toString();
    return serialized ? `${pathname || '/'}?${serialized}` : pathname || '/';
  }

  private static generateFromFields(
    config: VlessConfig,
    logPath: string,
    connectionMode: ConnectionMode,
    options: XrayConfigPipelineOptions,
  ): XrayConfig {
    const perf = options.performanceSettings ?? DEFAULT_PERFORMANCE_SETTINGS;
    const protocol = this.getStructuredProtocol(config);
    assertAllowInsecureNotUsed(config.allowInsecure, config);

    const outbound =
      protocol === 'wireguard'
        ? this.buildWireGuardOutbound(config)
        : protocol === 'socks' || protocol === 'http'
          ? this.buildPlainProxyOutbound(config, protocol, perf)
          : this.buildStreamOutbound(config, protocol, perf);

    const inbounds: XrayInbound[] = [
      ...createLocalProxyInbounds(perf.sniffingRouteOnly, options.ports),
      ...coreProbeRoute().inbounds,
    ];
    if (connectionMode === 'tun') {
      inbounds.unshift(
        createTunInbound({
          ...options,
          ipv6: options.tunIpv6,
          splitDefaultRoute: options.tunSplitDefaultRoute,
          dnsServers: perf.remoteDnsServers,
          sniffingRouteOnly: perf.sniffingRouteOnly,
          mtu: perf.tunMtu,
        }) as XrayInbound,
      );
    }

    const cfg: XrayConfig = {
      log: this.buildLogObject(perf, logPath),
      dns: buildDnsObject(perf, { tunMode: connectionMode === 'tun' }),
      inbounds,
      outbounds: [
        outbound,
        { protocol: 'freedom', tag: 'direct', settings: {} },
        { protocol: 'blackhole', tag: 'block', settings: {} },
      ],
      routing: {
        domainStrategy: perf.domainStrategy,
        rules: buildDefaultRoutingRules(perf, options.guardedSplit),
      },
    };

    applyStatsApi(cfg, options.ports?.api);
    applyRemoteDnsSettings(cfg, perf, {
      tunMode: connectionMode === 'tun',
    });
    if (connectionMode === 'tun') dropTunMulticast(cfg);
    applySocketOptions(cfg, perf, connectionMode);
    this.applyBundledVersionConstraint(cfg);
    return cfg;
  }

  private static buildWireGuardOutbound(config: VlessConfig): XrayOutbound {
    if (!config.wgSecretKey) {
      throw new Error('WireGuard outbound requires wgSecretKey.');
    }
    if (!config.wgAddress?.length) {
      throw new Error('WireGuard outbound requires wgAddress.');
    }
    if (!config.wgPeers?.length) {
      throw new Error('WireGuard outbound requires at least one peer.');
    }

    const settings: Record<string, unknown> = {
      secretKey: config.wgSecretKey,
      address: config.wgAddress,
      peers: config.wgPeers.map((peer) => {
        const entry: Record<string, unknown> = {
          endpoint: peer.endpoint,
          publicKey: peer.publicKey,
        };
        if (peer.preSharedKey) entry.preSharedKey = peer.preSharedKey;
        if (peer.keepAlive !== undefined) entry.keepAlive = peer.keepAlive;
        if (peer.allowedIPs?.length) entry.allowedIPs = peer.allowedIPs;
        return entry;
      }),
    };
    if (config.wgMtu !== undefined) settings.mtu = config.wgMtu;
    if (config.wgReserved?.length) settings.reserved = config.wgReserved;
    if (config.wgNoKernelTun !== undefined) {
      settings.noKernelTun = config.wgNoKernelTun;
    }

    const outbound: XrayOutbound = {
      protocol: 'wireguard',
      settings,
      tag: 'proxy',
    };
    const targetStrategy = wireGuardTargetStrategy(config.wgDomainStrategy);
    if (targetStrategy) outbound.targetStrategy = targetStrategy;
    return outbound;
  }

  /**
   * A SOCKS5 or HTTP proxy, as Xray's flat outbound settings write it. The
   * traffic itself is not encrypted on the way to the proxy, and its server
   * does not speak Mux.Cool, so no Mux.
   * @see https://xtls.github.io/config/outbounds/socks.html
   * @see https://xtls.github.io/config/outbounds/http.html
   */
  private static buildPlainProxyOutbound(
    config: VlessConfig,
    protocol: PlainProxyProtocol,
    perf: PerformanceSettings,
  ): XrayOutbound {
    const settings: Record<string, unknown> = {
      address: config.address,
      port: config.port,
    };
    if (config.username) {
      settings.user = config.username;
      settings.pass = config.password || '';
    }
    const streamSettings: Record<string, unknown> = {
      sockopt: { tcpFastOpen: perf.tcpFastOpen },
    };
    // An HTTPS proxy (`https://` link). HTTP/1.1, which every such proxy
    // speaks; h2 would switch Xray to HTTP/2 CONNECT.
    if (protocol === 'http' && config.security === 'tls') {
      streamSettings.security = 'tls';
      streamSettings.tlsSettings = {
        serverName: config.sni || config.address,
        alpn: ['http/1.1'],
        fingerprint: configuredFingerprint(config.fp) ?? perf.fingerprint,
      };
    }
    applyAntiDpiMasks(streamSettings, perf);
    return { protocol, settings, streamSettings, tag: 'proxy' };
  }

  private static buildStreamOutbound(
    config: VlessConfig,
    protocol: StreamOutboundProtocol,
    perf: PerformanceSettings,
  ): XrayOutbound {
    const transport =
      protocol === 'hysteria' ? 'hysteria' : this.normalizeTransport(config);
    const streamSettings: XrayStreamSettings = {
      method: transport,
      network: this.transportNetworkAlias(transport),
      security: this.getDefaultSecurity(config, protocol),
    };
    if (protocol === 'hysteria') {
      streamSettings.method = 'hysteria';
      streamSettings.network = 'hysteria';
      streamSettings.security = 'tls';
    }
    if (
      streamSettings.security === 'reality' &&
      !['raw', 'tcp', 'xhttp', 'grpc'].includes(transport)
    ) {
      throw new Error('REALITY transport requires RAW/TCP, XHTTP, or gRPC.');
    }

    if (protocol === 'shadowsocks') {
      assertSupportedShadowsocksMethod(config.method || '');
    }
    assertEncryptedPublicOutbound({
      protocol,
      address: config.address,
      streamSecurity: streamSettings.security,
      vlessEncryption: config.encryption,
    });

    const fingerprint = configuredFingerprint(config.fp) ?? perf.fingerprint;

    if (streamSettings.security === 'reality') {
      streamSettings.realitySettings = {
        fingerprint,
        serverName: config.sni || '',
        password: config.pbk || '',
        shortId: config.sid || '',
        spiderX: config.spx || '',
      };
      if (config.mldsa65Verify) {
        streamSettings.realitySettings.mldsa65Verify = config.mldsa65Verify;
      }
    } else if (streamSettings.security === 'tls') {
      streamSettings.tlsSettings = {
        serverName: config.sni || '',
        // XHTTP picks its HTTP version from the ALPN (`["h3"]` → QUIC).
        alpn: config.alpn?.length
          ? [...config.alpn]
          : this.tlsAlpnForTransport(transport),
        fingerprint,
      };
      if (config.pinnedPeerCertSha256) {
        streamSettings.tlsSettings.pinnedPeerCertSha256 =
          config.pinnedPeerCertSha256;
      }
      if (config.verifyPeerCertByName) {
        streamSettings.tlsSettings.verifyPeerCertByName =
          config.verifyPeerCertByName;
      }
      if (config.echConfigList) {
        streamSettings.tlsSettings.echConfigList = config.echConfigList;
      }
    }

    if (protocol === 'hysteria') {
      const auth = config.hysteriaAuth || config.password || '';
      if (!auth) {
        throw new Error(
          'Hysteria outbound requires hysteriaAuth (or password).',
        );
      }
      streamSettings.hysteriaSettings = {
        version: 2,
        auth,
      };
    }

    if (transport === 'websocket') {
      streamSettings.wsSettings = {
        path: this.withWebSocketEarlyData(
          config.path || '/',
          config.wsMaxEarlyData,
        ),
        host: config.host || config.sni || '',
      };
    }

    if (transport === 'httpupgrade') {
      streamSettings.httpupgradeSettings = {
        path: this.withWebSocketEarlyData(
          config.path || '/',
          config.wsMaxEarlyData,
        ),
        host: config.host || config.sni || '',
      } as Record<string, unknown>;
    }

    if (transport === 'grpc') {
      streamSettings.grpcSettings = {
        serviceName: config.serviceName || '',
        ...(config.authority ? { authority: config.authority } : {}),
        // Share-link `mode=multi` (default `gun`).
        ...(config.mode === 'multi' ? { multiMode: true } : {}),
      };
    }

    if (transport === 'raw' && config.headerType === 'http') {
      streamSettings.rawSettings = { header: buildRawHttpHeader(config) };
    }

    if (transport === 'xhttp') {
      const extra =
        config.xhttpExtra || config.noGRPCHeader !== undefined
          ? {
              ...(config.xhttpExtra ?? {}),
              ...(config.noGRPCHeader !== undefined
                ? { noGRPCHeader: config.noGRPCHeader }
                : {}),
            }
          : undefined;
      streamSettings.xhttpSettings = {
        path: config.path || '/',
        host: config.host || config.sni || '',
      };
      if (config.mode) {
        streamSettings.xhttpSettings.mode = config.mode;
      }
      if (extra) {
        streamSettings.xhttpSettings.extra = extra;
      }
      this.applyXhttpMaxConnections(streamSettings, perf.xhttpMaxConnections);
    }

    if (transport === 'mkcp') {
      streamSettings.kcpSettings = {
        mtu: 1350,
        tti: 20,
        uplinkCapacity: 50,
        downlinkCapacity: 100,
        congestion: true,
        readBufferSize: 4,
        writeBufferSize: 4,
        header: { type: 'none' },
      };
    }

    const finalmask = this.buildFinalmask(config, protocol, perf);
    if (finalmask) {
      streamSettings.finalmask = finalmask;
    }
    applyAntiDpiMasks(streamSettings as MutableStreamSettings, perf);

    const hasVisionFlow =
      protocol === 'vless' && !!(config.flow && config.flow.trim() !== '');
    const forceMux =
      protocol === 'trojan' && requiresPublicTrojanMux(config.address);
    const mux = this.buildMuxSettings(transport, hasVisionFlow, perf, {
      forceMux,
    });

    const outbound: XrayOutbound = {
      protocol,
      settings: this.buildOutboundSettings(config, protocol, hasVisionFlow),
      streamSettings: {
        ...streamSettings,
        sockopt: { tcpFastOpen: perf.tcpFastOpen },
      },
      mux,
      tag: 'proxy',
    };
    return outbound;
  }

  private static buildFinalmask(
    config: VlessConfig,
    protocol: StructuredOutboundProtocol,
    perf: PerformanceSettings,
  ): Record<string, unknown> | undefined {
    let finalmask: Record<string, unknown> | undefined = config.finalmask
      ? (JSON.parse(JSON.stringify(config.finalmask)) as Record<
          string,
          unknown
        >)
      : undefined;
    if (finalmask) migrateLegacyUdpHop(finalmask);

    const obfsType = (config.hysteriaObfs?.type || '').toLowerCase();
    const obfsPassword = config.hysteriaObfs?.password;
    // Gecko is salamander with a packet size range (Hysteria v2.9.2).
    const isSalamander = obfsType === 'salamander' || obfsType === 'gecko';
    // A salamander mask from the server's own finalmask wins.
    if (
      protocol === 'hysteria' &&
      isSalamander &&
      obfsPassword &&
      !hasUdpMask(finalmask, 'salamander')
    ) {
      const settings: Record<string, unknown> = { password: obfsPassword };
      if (config.hysteriaObfs?.packetSize) {
        settings.packetSize = config.hysteriaObfs.packetSize;
      }
      finalmask ??= {};
      // Right on the socket, but before a dialing mask such as `udphop`.
      addUdpMasks(finalmask, [{ type: 'salamander', settings }]);
    }

    return protocol === 'hysteria'
      ? withHysteriaBandwidth(finalmask, config, perf)
      : finalmask;
  }

  private static buildOutboundSettings(
    config: VlessConfig,
    protocol: StreamOutboundProtocol,
    hasVisionFlow: boolean,
  ): Record<string, unknown> {
    if (protocol === 'hysteria') {
      return {
        version: 2,
        address: config.address,
        port: config.port,
      };
    }
    if (protocol === 'trojan') {
      return {
        address: config.address,
        port: config.port,
        password: config.password || '',
      };
    }
    if (protocol === 'vmess') {
      return {
        address: config.address,
        port: config.port,
        id: config.userId || config.uuid,
        security: normalizeVmessSecurity(config.vmessSecurity),
      };
    }
    if (protocol === 'shadowsocks') {
      const method = config.method || '';
      assertSupportedShadowsocksMethod(method);
      return {
        address: config.address,
        port: config.port,
        method,
        password: config.password || '',
      };
    }
    // Simplified VLESS outbound (current Project X docs); vnext is legacy.
    const settings: Record<string, unknown> = {
      address: config.address,
      port: config.port,
      id: config.userId || config.uuid,
      encryption: config.encryption || 'none',
    };
    if (hasVisionFlow && config.flow) {
      settings.flow = config.flow;
    }
    return settings;
  }

  /**
   * Apply the user-facing XHTTP xmux.maxConnections knob.
   * Clears maxConcurrency when present — Xray rejects both together.
   */
  private static applyXhttpMaxConnections(
    streamSettings: MutableStreamSettings | XrayStreamSettings,
    maxConnections: number,
  ): void {
    const mutable = streamSettings as MutableStreamSettings;
    const xhttpKey = mutable.xhttpSettings
      ? 'xhttpSettings'
      : mutable.splithttpSettings
        ? 'splithttpSettings'
        : null;
    if (!xhttpKey) return;
    const xhttp = mutable[xhttpKey];
    if (!xhttp || typeof xhttp !== 'object' || Array.isArray(xhttp)) return;

    const existingExtra =
      xhttp.extra &&
      typeof xhttp.extra === 'object' &&
      !Array.isArray(xhttp.extra)
        ? (xhttp.extra as MutableConfigNode)
        : {};
    const existingXmux =
      existingExtra.xmux &&
      typeof existingExtra.xmux === 'object' &&
      !Array.isArray(existingExtra.xmux)
        ? { ...(existingExtra.xmux as MutableConfigNode) }
        : {};

    delete existingXmux.maxConcurrency;
    existingXmux.maxConnections = maxConnections;
    xhttp.extra = { ...existingExtra, xmux: existingXmux };
  }

  private static buildMuxSettings(
    transport: unknown,
    hasVisionFlow: boolean,
    perf: PerformanceSettings,
    options: { forceMux?: boolean } = {},
  ): XrayMuxSettings {
    // XHTTP multiplexes by itself (XMUX), and an XHTTP inbound only lets UDP
    // through Mux.Cool (`app/proxyman/inbound`), so TCP over Mux would fail.
    if (
      transport === 'grpc' ||
      transport === 'hysteria' ||
      transport === 'xhttp' ||
      transport === 'splithttp'
    ) {
      return { enabled: false };
    }
    if (hasVisionFlow) {
      // Vision + XUDP mux makes TUN DNS (and the first REALITY dial) wait on
      // the mux client. Disable mux entirely for Vision outbounds.
      return { enabled: false };
    }
    if (transport === 'xdrive') {
      // XDRIVE carries every connection over Mux.Cool and Xray rejects it
      // without; upstream main turns Mux on for it by itself (c5ccb356a).
      return {
        enabled: true,
        concurrency: perf.muxConcurrency,
        xudpConcurrency: perf.xudpConcurrency,
        xudpProxyUDP443:
          perf.xudpProxyUDP443 === 'skip' ? 'reject' : perf.xudpProxyUDP443,
      };
    }
    return {
      enabled: options.forceMux === true ? true : perf.muxEnabled,
      concurrency: perf.muxConcurrency,
      xudpConcurrency: perf.xudpConcurrency,
      xudpProxyUDP443: perf.xudpProxyUDP443,
    };
  }
}
