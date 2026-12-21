export interface Subscription {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  /** Opt-in to sending a provider-scoped installation identifier. */
  sendHwid?: boolean;
}

import type { XrayConfig } from './xray-types';

export type ServerProtocol =
  | 'vless'
  | 'vmess'
  | 'trojan'
  | 'shadowsocks'
  | 'hysteria'
  | 'wireguard'
  | 'socks'
  | 'http'
  /** Comes only from JSON configs: there is no share-link format for it. */
  | 'masque';

/**
 * Every Xray outbound protocol that carries traffic to a server. Raw configs
 * may tag only these `proxy`.
 */
export const SERVER_PROTOCOLS: readonly ServerProtocol[] = [
  'vless',
  'vmess',
  'trojan',
  'shadowsocks',
  'hysteria',
  'wireguard',
  'socks',
  'http',
  'masque',
];

export function isServerProtocol(value: unknown): value is ServerProtocol {
  return (SERVER_PROTOCOLS as readonly unknown[]).includes(value);
}

export type ServerTransport =
  | 'tcp'
  | 'raw'
  | 'kcp'
  | 'mkcp'
  | 'ws'
  | 'websocket'
  | 'grpc'
  | 'xhttp'
  | 'splithttp'
  | 'httpupgrade'
  | 'hysteria'
  /** JSON configs only: storage-backed, no share-link format. */
  | 'xdrive'
  /**
   * Legacy transports. Bundled Xray rejects them; the compiler keeps them in the
   * type only to surface a precise error for persisted/imported servers.
   */
  | 'http'
  | 'quic';

export type WireGuardPeer = {
  endpoint: string;
  publicKey: string;
  preSharedKey?: string;
  keepAlive?: number;
  allowedIPs?: string[];
};

export interface ServerConfig {
  uuid: string;
  userId?: string; // original VLESS user UUID used for auth
  address: string;
  port: number;
  name: string;
  source?: 'subscription' | 'manual';
  subscriptionId?: string; // which Subscription this server came from
  /**
   * Outbound protocol for this server. Defaults to 'vless' when absent for
   * backwards compatibility.
   */
  protocol?: ServerProtocol;
  /** Trojan/Shadowsocks/Hysteria auth password; SOCKS/HTTP proxy password. */
  password?: string;
  /** SOCKS/HTTP proxy user; absent when the proxy needs no login. */
  username?: string;
  /** Shadowsocks cipher method (only used when protocol === 'shadowsocks'). */
  method?: string;
  /** Allow self-signed / mismatched TLS certificates (from link params). */
  allowInsecure?: boolean;
  /** Certificate pinning (replaces allowInsecure-style trust). */
  pinnedPeerCertSha256?: string;
  /** TLS certificate name override. */
  verifyPeerCertByName?: string;
  /** TLS Encrypted Client Hello config list (client). */
  echConfigList?: string;
  /** TLS ALPN from the share link (`alpn=h2,http/1.1`); XHTTP picks H3 on `["h3"]`. */
  alpn?: string[];
  /**
   * VMess security when protocol === 'vmess'.
   * `none` / `zero` are accepted from older links and coerced to `auto`
   * (removed in Xray 26.7+).
   */
  vmessSecurity?:
    'aes-128-gcm' | 'chacha20-poly1305' | 'auto' | 'none' | 'zero';
  flow?: string; // xtls-rprx-vision
  encryption?: string;
  type?: ServerTransport;
  security?: 'reality' | 'tls' | 'none';
  sni?: string;
  fp?: string; // chrome, firefox, safari, etc.
  pbk?: string; // reality public key
  sid?: string; // reality short id
  spx?: string; // reality spiderX
  /** REALITY post-quantum certificate verify key (client). */
  mldsa65Verify?: string;
  /** Opaque streamSettings.finalmask passthrough / emit. */
  finalmask?: Record<string, unknown>;

  // WS / HTTPUpgrade / XHTTP; also RAW HTTP camouflage (`headerType: 'http'`)
  path?: string;
  host?: string;
  /** RAW (TCP) camouflage header from `headerType=http`. */
  headerType?: 'http';
  wsMaxEarlyData?: number;

  // XHTTP specific
  mode?: string;
  xhttpExtra?: Record<string, unknown>;
  noGRPCHeader?: boolean;

  // gRPC specific
  serviceName?: string;
  authority?: string;

  // Hysteria2
  hysteriaAuth?: string;
  /** `packetSize` ("min-max") turns salamander into Gecko obfs. */
  hysteriaObfs?: { type?: string; password?: string; packetSize?: string };
  /**
   * The client's measured link speed in Mbit/s (`upmbps`/`downmbps`), sent
   * to the server as `finalmask.quicParams.brutalUp`/`brutalDown`: a server
   * with Brutal then sends at that fixed rate instead of BBR.
   */
  hysteriaUpMbps?: number;
  hysteriaDownMbps?: number;

  // WireGuard
  wgSecretKey?: string;
  wgAddress?: string[];
  wgPeers?: WireGuardPeer[];
  wgMtu?: number;
  wgReserved?: number[];
  wgNoKernelTun?: boolean;
  /**
   * Legacy WireGuard `settings.domainStrategy`, emitted as the outbound's
   * `targetStrategy` (Xray 26.9.30+ ignores the old field).
   */
  wgDomainStrategy?: string;

  // Ping information
  ping?: number | null;
  pingTime?: number;
  /**
   * True when the latency is the last known value carried through a refresh,
   * but has not been confirmed by a safe idle-state ping yet.
   */
  pingStale?: boolean;

  // Full Xray config from JSON subscription
  rawConfig?: XrayConfig;

  /**
   * The share link this server was parsed from (`vless://…`), for "copy
   * link". Not part of the server's identity; absent for JSON servers and
   * for servers stored before it was kept.
   */
  shareLink?: string;
}

export type VlessConfig = ServerConfig;

export type ConnectionMode = 'proxy' | 'tun';

export type XudpProxyUDP443 = 'reject' | 'allow' | 'skip';
export type LogLevel = 'debug' | 'info' | 'warning' | 'error' | 'none';
export type DomainStrategy = 'AsIs' | 'IPIfNonMatch' | 'IPOnDemand';
export type TlsFingerprint =
  | 'chrome'
  | 'firefox'
  | 'safari'
  | 'ios'
  | 'android'
  | 'edge'
  | '360'
  | 'qq'
  | 'random'
  | 'randomized';

/** Xray `dns.queryStrategy`. Used for TUN; proxy mode stays IPv4-only. */
export type TunDnsQueryStrategy = 'UseIPv4' | 'UseIPv6' | 'UseIP' | 'UseSystem';

/**
 * How server latency is measured: `tcp` times a TCP connect (plus a TLS
 * handshake check), `real` times an HTTP request through a throwaway Xray.
 */
export type PingMethod = 'tcp' | 'real';

/**
 * Where traffic no user rule matched goes: `all` tunnels it (exclusions and
 * direct apps still bypass), `sites` / `apps` send it direct and tunnel only
 * the selected sites or applications.
 */
export type RoutingMode = 'all' | 'sites' | 'apps';

export const VALID_XUDP_PROXY_UDP_443_VALUES: readonly XudpProxyUDP443[] = [
  'reject',
  'allow',
  'skip',
] as const;
export const VALID_LOG_LEVELS: readonly LogLevel[] = [
  'debug',
  'info',
  'warning',
  'error',
  'none',
] as const;
export const VALID_DOMAIN_STRATEGIES: readonly DomainStrategy[] = [
  'AsIs',
  'IPIfNonMatch',
  'IPOnDemand',
] as const;
export const VALID_TLS_FINGERPRINTS: readonly TlsFingerprint[] = [
  'chrome',
  'firefox',
  'safari',
  'ios',
  'android',
  'edge',
  '360',
  'qq',
  'random',
  'randomized',
] as const;

/**
 * Splitting the TLS ClientHello (Xray's `fragment` TCP mask) so DPI cannot
 * read the SNI from one packet: `standard` in chunks of 100–200 bytes 10–20 ms
 * apart (v2rayN's default), `strong` in 10–30 bytes 2–8 ms apart (Hiddify's).
 */
export type TlsFragmentMode = 'off' | 'standard' | 'strong';
export const VALID_TLS_FRAGMENT_MODES: readonly TlsFragmentMode[] = [
  'off',
  'standard',
  'strong',
] as const;

export type RemoteDnsPreset = 'cloudflare' | 'google' | 'quad9' | 'custom';
export const VALID_REMOTE_DNS_PRESETS: readonly RemoteDnsPreset[] = [
  'cloudflare',
  'google',
  'quad9',
  'custom',
] as const;

/**
 * How Xray's DNS module asks the remote resolvers, through the proxy: plain
 * UDP, DNS over TCP (`tcp://`), or DNS over HTTPS (`https://<ip>/dns-query`).
 * Xray has no DoT, and its DoQ (`quic+local://`) only goes past the tunnel.
 * @see https://xtls.github.io/config/dns.html
 */
export type RemoteDnsTransport = 'udp' | 'tcp' | 'https';
export const VALID_REMOTE_DNS_TRANSPORTS: readonly RemoteDnsTransport[] = [
  'udp',
  'tcp',
  'https',
] as const;
export const VALID_PING_METHODS: readonly PingMethod[] = [
  'tcp',
  'real',
] as const;
export const VALID_ROUTING_MODES: readonly RoutingMode[] = [
  'all',
  'sites',
  'apps',
] as const;
export const VALID_TUN_DNS_QUERY_STRATEGIES: readonly TunDnsQueryStrategy[] = [
  'UseIPv4',
  'UseIPv6',
  'UseIP',
  'UseSystem',
] as const;
/** IPv6 minimum; ethernet maximum. User-tunable because VLESS/REALITY overhead varies. */
export const TUN_MTU_MIN = 1280;
export const TUN_MTU_MAX = 1500;
export const TUN_MTU_DEFAULT = 1400;

export const REMOTE_DNS_PRESET_SERVERS: Record<
  Exclude<RemoteDnsPreset, 'custom'>,
  readonly [string, string]
> = {
  cloudflare: ['1.1.1.1', '1.0.0.1'],
  google: ['8.8.8.8', '8.8.4.4'],
  quad9: ['9.9.9.9', '149.112.112.112'],
};

export interface PerformanceSettings {
  muxEnabled: boolean;
  muxConcurrency: number;
  xudpConcurrency: number;
  xudpProxyUDP443: XudpProxyUDP443;
  /**
   * XHTTP `extra.xmux.maxConnections`. Matches Xray 26.7.28+ default (3).
   * Raise toward 6 if a server feels connection-starved; keep low for anti-TSPU.
   */
  xhttpMaxConnections: number;
  /** Remote DNS preset for Xray dns.servers / TUN OS DNS (no localhost). */
  remoteDnsPreset: RemoteDnsPreset;
  /** 1–2 IPv4 resolvers; filled from preset unless custom. */
  remoteDnsServers: string[];
  tcpFastOpen: boolean;
  sniffingRouteOnly: boolean;
  logLevel: LogLevel;
  fingerprint: TlsFingerprint;
  blockAds: boolean;
  blockBittorrent: boolean;
  domainStrategy: DomainStrategy;
  /**
   * Windows TUN only: adapter (its Windows name, e.g. `Ethernet 2`) that Xray
   * binds its own sockets to. Empty picks the adapter carrying the system
   * default route.
   */
  tunOutboundInterface: string;
  /**
   * Advertised TUN MTU. 1400 leaves room for VLESS/REALITY/TLS on a 1500 path;
   * drop toward 1280 on slow/lossy nodes, raise to 1500 if the path is clean.
   */
  tunMtu: number;
  /**
   * Xray DNS queryStrategy in TUN mode. `UseIPv4` skips Windows AAAA-first
   * hangs (~10–12s). `UseSystem`/`UseIP` if IPv6 destinations must resolve.
   */
  tunDnsQueryStrategy: TunDnsQueryStrategy;
  /**
   * Windows TUN with Xray auto-route only: Xray's `autoSystemWfpBlockLeak:
   * ["dns"]` keeps DNS of every program but Xray inside the TUN: port 53 and,
   * since Xray v26.10.31, DNS over TLS/QUIC on port 853. Off by
   * default, as in Xray: it breaks local resolvers on 127.0.0.1:53, another
   * VPN's DNS, VMs resolving through the host's NAT and captive portals.
   */
  tunBlockDnsLeaks: boolean;
  /** Desktop TUN. Keep direct access blocked during server changes and failures. */
  tunKillSwitch: boolean;
  windowsKillSwitchExceptions: boolean;
  /**
   * Split tunneling: hosts that leave through the physical interface instead of
   * the tunnel. Bare hosts cover subdomains; `full:`/`keyword:`/`geosite:`
   * matchers are stored verbatim.
   */
  bypassDomains: string[];
  /** Split tunneling by address: IPs, CIDR blocks, or `geoip:` tags. */
  bypassIps: string[];
  /** Default route for traffic that no routing rule matched. */
  routingMode: RoutingMode;
  /**
   * Sites tunnelled in `sites` mode; same entry syntax as `bypassDomains`.
   * Kept while another mode is active so switching back restores them.
   */
  proxyDomains: string[];
  /** Addresses tunnelled in `sites` mode; same syntax as `bypassIps`. */
  proxyIps: string[];
  /**
   * Executable names (`chrome.exe`) tunnelled in `apps` mode, matched by
   * Xray's `process` rule against the process that owns the connection.
   */
  proxyApps: string[];
  /** Executable names that always leave directly, in every mode. */
  directApps: string[];
  /** Latency probe used by the ping buttons and unattended refreshes. */
  pingMethod: PingMethod;
  /**
   * This device's measured link speed in Mbit/s for Hysteria2 servers whose
   * link declares none (`upmbps`/`downmbps`, `fm.quicParams`): a server with
   * Brutal then sends at that fixed rate instead of BBR. 0 = not set.
   */
  hysteriaUpMbps: number;
  hysteriaDownMbps: number;
  /**
   * TLS ClientHello split for every server over TCP with TLS or REALITY. A
   * server's own `fragment` mask (from `fm`) wins.
   */
  tlsFragment: TlsFragmentMode;
  /**
   * Random UDP packets before the first real one (Xray's `noise` UDP mask), for
   * Hysteria2, mKCP and XHTTP over QUIC. A server's own `noise` mask wins.
   */
  udpNoise: boolean;
  /** Protocol of the remote resolvers; the TUN adapter keeps their IPs. */
  remoteDnsTransport: RemoteDnsTransport;
  /**
   * TUN only: Xray answers the system's A/AAAA queries with addresses from
   * 198.18.0.0/15 (and fc00::/18 with IPv6) and maps them back to the domain,
   * so a connection starts without waiting for the remote resolver.
   */
  fakeDns: boolean;
  /**
   * Linux: Multipath TCP to the server (`sockopt.tcpMptcp`); Go falls back to
   * plain TCP where the server does not speak it, and ignores it elsewhere.
   */
  tcpMptcp: boolean;
  /**
   * Linux, VPN mode only: `SO_MARK` on Xray's own sockets (`sockopt.mark`)
   * for policy routing. Needs CAP_NET_ADMIN, which Xray has only when
   * elevated for TUN. 0 = none.
   */
  socketMark: number;
  /**
   * Proxy mode: the network interface Xray's own connections leave through
   * (`sockopt.interface`), e.g. `Ethernet 2`, `eth0`, `en0`. Empty = the
   * system's choice. VPN mode binds through `tunOutboundInterface` instead.
   */
  bindInterface: string;
}

/** Largest `sockopt.mark` (Xray reads it as an int32). */
export const SOCKET_MARK_MAX = 2147483647;

export const DEFAULT_PERFORMANCE_SETTINGS: PerformanceSettings = {
  muxEnabled: false,
  muxConcurrency: 8,
  xudpConcurrency: 16,
  xudpProxyUDP443: 'reject',
  xhttpMaxConnections: 3,
  remoteDnsPreset: 'cloudflare',
  remoteDnsServers: [...REMOTE_DNS_PRESET_SERVERS.cloudflare],
  tcpFastOpen: true,
  sniffingRouteOnly: true,
  logLevel: 'warning',
  fingerprint: 'chrome',
  blockAds: false,
  blockBittorrent: false,
  domainStrategy: 'AsIs',
  tunOutboundInterface: '',
  tunMtu: TUN_MTU_DEFAULT,
  tunDnsQueryStrategy: 'UseIPv4',
  tunBlockDnsLeaks: false,
  tunKillSwitch: false,
  windowsKillSwitchExceptions: false,
  // VK blocks or throttles traffic from many VPN exit IPs, so it is excluded
  // out of the box; users can drop it in the network settings.
  bypassDomains: ['vk.com'],
  bypassIps: [],
  routingMode: 'all',
  proxyDomains: [],
  proxyIps: [],
  proxyApps: [],
  directApps: [],
  // A TCP connect only shows that the port answers: behind DPI, or another
  // VPN's own TCP stack, servers that pass no traffic still look alive.
  pingMethod: 'real',
  // A speed only this device can measure; without one, servers keep BBR.
  hysteriaUpMbps: 0,
  hysteriaDownMbps: 0,
  // Off as in Xray: both cost latency and help only where DPI looks for them.
  tlsFragment: 'off',
  udpNoise: false,
  remoteDnsTransport: 'udp',
  // Apps keep fake addresses cached after the VPN goes off.
  fakeDns: false,
  tcpMptcp: false,
  socketMark: 0,
  bindInterface: '',
};
