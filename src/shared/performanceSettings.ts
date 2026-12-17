import {
  DEFAULT_PERFORMANCE_SETTINGS,
  PerformanceSettings,
  REMOTE_DNS_PRESET_SERVERS,
  RemoteDnsPreset,
  VALID_DOMAIN_STRATEGIES,
  VALID_LOG_LEVELS,
  VALID_REMOTE_DNS_PRESETS,
  VALID_REMOTE_DNS_TRANSPORTS,
  RemoteDnsTransport,
  VALID_TLS_FINGERPRINTS,
  VALID_TLS_FRAGMENT_MODES,
  VALID_TUN_DNS_QUERY_STRATEGIES,
  TlsFragmentMode,
  VALID_XUDP_PROXY_UDP_443_VALUES,
  TUN_MTU_MAX,
  TUN_MTU_MIN,
  SOCKET_MARK_MAX,
  TunDnsQueryStrategy,
  VALID_PING_METHODS,
  VALID_ROUTING_MODES,
  PingMethod,
  RoutingMode,
} from './types';
import { isValidIpv4Address } from './networkAddresses';
import { normalizeBypassDomains, normalizeBypassIps } from './splitTunneling';
import { normalizeAppEntries } from './appRouting';
import { normalizeHysteriaMbps } from './hysteriaBandwidth';

export { isValidIpv4Address };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function clamp(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, value));
}

function normalizeIpv4List(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (!isValidIpv4Address(entry)) continue;
    const ip = entry.trim();
    if (!out.includes(ip)) out.push(ip);
    if (out.length >= 2) break;
  }
  return out;
}

/** Windows caps adapter aliases at 256 UTF-16 units (IF_MAX_STRING_SIZE). */
export const NETWORK_INTERFACE_NAME_MAX_LENGTH = 256;

/**
 * An adapter alias as Windows reports it, or '' (automatic). Anything that
 * could not be an alias — control characters, oversized values — falls back to
 * automatic rather than reaching Xray or a PowerShell script.
 */
export function normalizeNetworkInterfaceName(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (value.trim().length === 0) return '';
  if (value.length > NETWORK_INTERFACE_NAME_MAX_LENGTH) return '';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return '';
  return value;
}

export function resolveRemoteDnsServers(
  preset: RemoteDnsPreset,
  customServers: unknown,
): string[] {
  if (preset !== 'custom') {
    return [...REMOTE_DNS_PRESET_SERVERS[preset]];
  }
  const custom = normalizeIpv4List(customServers);
  return custom.length > 0
    ? custom
    : [...DEFAULT_PERFORMANCE_SETTINGS.remoteDnsServers];
}

export function sameStringList(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

/** Structural equality across every persisted performance field. */
export function performanceSettingsEqual(
  left: PerformanceSettings,
  right: PerformanceSettings,
): boolean {
  return (
    left.muxEnabled === right.muxEnabled &&
    left.muxConcurrency === right.muxConcurrency &&
    left.xudpConcurrency === right.xudpConcurrency &&
    left.xudpProxyUDP443 === right.xudpProxyUDP443 &&
    left.xhttpMaxConnections === right.xhttpMaxConnections &&
    left.remoteDnsPreset === right.remoteDnsPreset &&
    sameStringList(left.remoteDnsServers, right.remoteDnsServers) &&
    left.tcpFastOpen === right.tcpFastOpen &&
    left.sniffingRouteOnly === right.sniffingRouteOnly &&
    left.logLevel === right.logLevel &&
    left.fingerprint === right.fingerprint &&
    left.blockAds === right.blockAds &&
    left.blockBittorrent === right.blockBittorrent &&
    left.domainStrategy === right.domainStrategy &&
    left.tunOutboundInterface === right.tunOutboundInterface &&
    left.tunMtu === right.tunMtu &&
    left.tunDnsQueryStrategy === right.tunDnsQueryStrategy &&
    left.tunBlockDnsLeaks === right.tunBlockDnsLeaks &&
    left.tunKillSwitch === right.tunKillSwitch &&
    left.windowsKillSwitchExceptions === right.windowsKillSwitchExceptions &&
    sameStringList(left.bypassDomains, right.bypassDomains) &&
    sameStringList(left.bypassIps, right.bypassIps) &&
    left.routingMode === right.routingMode &&
    sameStringList(left.proxyDomains, right.proxyDomains) &&
    sameStringList(left.proxyIps, right.proxyIps) &&
    sameStringList(left.proxyApps, right.proxyApps) &&
    sameStringList(left.directApps, right.directApps) &&
    left.pingMethod === right.pingMethod &&
    left.hysteriaUpMbps === right.hysteriaUpMbps &&
    left.hysteriaDownMbps === right.hysteriaDownMbps &&
    left.tlsFragment === right.tlsFragment &&
    left.udpNoise === right.udpNoise &&
    left.remoteDnsTransport === right.remoteDnsTransport &&
    left.fakeDns === right.fakeDns &&
    left.tcpMptcp === right.tcpMptcp &&
    left.socketMark === right.socketMark &&
    left.bindInterface === right.bindInterface
  );
}

/**
 * Pre-lean Xray defaults (TCP mux, ad/BT blocks, IPIfNonMatch).
 * Later keys (DNS, split tunnel, TUN backend) were added after this blob.
 */
export const LEGACY_PERFORMANCE_CORE = {
  muxEnabled: true,
  muxConcurrency: 8,
  xudpConcurrency: 16,
  xudpProxyUDP443: 'reject',
  tcpFastOpen: true,
  sniffingRouteOnly: true,
  logLevel: 'warning',
  fingerprint: 'chrome',
  blockAds: true,
  blockBittorrent: true,
  domainStrategy: 'IPIfNonMatch',
} as const;

/**
 * True when the store still has the old heavy defaults and the user did not
 * save any later field. A present later key — including an empty bypass list —
 * is treated as an explicit value and blocks migration.
 */
export function isUnmodifiedLegacyPerformanceSettings(value: unknown): boolean {
  if (!isRecord(value)) {
    return false;
  }

  for (const [key, expected] of Object.entries(LEGACY_PERFORMANCE_CORE)) {
    if (value[key] !== expected) {
      return false;
    }
  }

  for (const key of [
    'bypassDomains',
    'bypassIps',
    'routingMode',
    'proxyDomains',
    'proxyIps',
    'proxyApps',
    'directApps',
  ]) {
    if (key in value) return false;
  }
  if ('pingMethod' in value && value.pingMethod !== 'tcp') {
    return false;
  }
  if ('remoteDnsPreset' in value && value.remoteDnsPreset !== 'cloudflare') {
    return false;
  }
  if ('remoteDnsServers' in value) {
    if (
      !Array.isArray(value.remoteDnsServers) ||
      !sameStringList(value.remoteDnsServers as string[], [
        '1.1.1.1',
        '1.0.0.1',
      ])
    ) {
      return false;
    }
  }
  if ('xhttpMaxConnections' in value && value.xhttpMaxConnections !== 3) {
    return false;
  }
  // Removed setting; its legacy default was `powershell`.
  if (
    'windowsTunRouting' in value &&
    value.windowsTunRouting !== 'powershell'
  ) {
    return false;
  }
  if ('tunOutboundInterface' in value && value.tunOutboundInterface !== '') {
    return false;
  }
  if (
    'tunMtu' in value &&
    value.tunMtu !== DEFAULT_PERFORMANCE_SETTINGS.tunMtu
  ) {
    return false;
  }
  if (
    'tunDnsQueryStrategy' in value &&
    value.tunDnsQueryStrategy !==
      DEFAULT_PERFORMANCE_SETTINGS.tunDnsQueryStrategy
  ) {
    return false;
  }
  if (
    'tunBlockDnsLeaks' in value &&
    value.tunBlockDnsLeaks !== DEFAULT_PERFORMANCE_SETTINGS.tunBlockDnsLeaks
  ) {
    return false;
  }
  if (
    value.tunKillSwitch === true ||
    value.windowsKillSwitchExceptions === true
  )
    return false;
  for (const key of ['hysteriaUpMbps', 'hysteriaDownMbps']) {
    if (key in value && normalizeHysteriaMbps(value[key]) !== 0) return false;
  }
  if ('tlsFragment' in value && value.tlsFragment !== 'off') return false;
  if ('udpNoise' in value && value.udpNoise !== false) return false;
  if ('remoteDnsTransport' in value && value.remoteDnsTransport !== 'udp') {
    return false;
  }
  if ('fakeDns' in value && value.fakeDns !== false) return false;
  if ('tcpMptcp' in value && value.tcpMptcp !== false) return false;
  if ('socketMark' in value && value.socketMark !== 0) return false;
  if ('bindInterface' in value && value.bindInterface !== '') return false;
  return true;
}

export function normalizePerformanceSettings(
  value: unknown,
): PerformanceSettings {
  if (!isRecord(value)) {
    return DEFAULT_PERFORMANCE_SETTINGS;
  }

  const remoteDnsPreset = VALID_REMOTE_DNS_PRESETS.includes(
    value.remoteDnsPreset as RemoteDnsPreset,
  )
    ? (value.remoteDnsPreset as RemoteDnsPreset)
    : DEFAULT_PERFORMANCE_SETTINGS.remoteDnsPreset;

  return {
    muxEnabled:
      typeof value.muxEnabled === 'boolean'
        ? value.muxEnabled
        : DEFAULT_PERFORMANCE_SETTINGS.muxEnabled,
    muxConcurrency: clamp(
      value.muxConcurrency,
      1,
      1024,
      DEFAULT_PERFORMANCE_SETTINGS.muxConcurrency,
    ),
    xudpConcurrency: clamp(
      value.xudpConcurrency,
      1,
      1024,
      DEFAULT_PERFORMANCE_SETTINGS.xudpConcurrency,
    ),
    xudpProxyUDP443: VALID_XUDP_PROXY_UDP_443_VALUES.includes(
      value.xudpProxyUDP443 as PerformanceSettings['xudpProxyUDP443'],
    )
      ? (value.xudpProxyUDP443 as PerformanceSettings['xudpProxyUDP443'])
      : DEFAULT_PERFORMANCE_SETTINGS.xudpProxyUDP443,
    xhttpMaxConnections: clamp(
      value.xhttpMaxConnections,
      1,
      16,
      DEFAULT_PERFORMANCE_SETTINGS.xhttpMaxConnections,
    ),
    remoteDnsPreset,
    remoteDnsServers: resolveRemoteDnsServers(
      remoteDnsPreset,
      value.remoteDnsServers,
    ),
    tcpFastOpen:
      typeof value.tcpFastOpen === 'boolean'
        ? value.tcpFastOpen
        : DEFAULT_PERFORMANCE_SETTINGS.tcpFastOpen,
    sniffingRouteOnly:
      typeof value.sniffingRouteOnly === 'boolean'
        ? value.sniffingRouteOnly
        : DEFAULT_PERFORMANCE_SETTINGS.sniffingRouteOnly,
    logLevel: VALID_LOG_LEVELS.includes(
      value.logLevel as PerformanceSettings['logLevel'],
    )
      ? (value.logLevel as PerformanceSettings['logLevel'])
      : DEFAULT_PERFORMANCE_SETTINGS.logLevel,
    fingerprint: VALID_TLS_FINGERPRINTS.includes(
      value.fingerprint as PerformanceSettings['fingerprint'],
    )
      ? (value.fingerprint as PerformanceSettings['fingerprint'])
      : DEFAULT_PERFORMANCE_SETTINGS.fingerprint,
    blockAds:
      typeof value.blockAds === 'boolean'
        ? value.blockAds
        : DEFAULT_PERFORMANCE_SETTINGS.blockAds,
    blockBittorrent:
      typeof value.blockBittorrent === 'boolean'
        ? value.blockBittorrent
        : DEFAULT_PERFORMANCE_SETTINGS.blockBittorrent,
    domainStrategy: VALID_DOMAIN_STRATEGIES.includes(
      value.domainStrategy as PerformanceSettings['domainStrategy'],
    )
      ? (value.domainStrategy as PerformanceSettings['domainStrategy'])
      : DEFAULT_PERFORMANCE_SETTINGS.domainStrategy,
    tunOutboundInterface: normalizeNetworkInterfaceName(
      value.tunOutboundInterface,
    ),
    tunMtu: clamp(
      value.tunMtu,
      TUN_MTU_MIN,
      TUN_MTU_MAX,
      DEFAULT_PERFORMANCE_SETTINGS.tunMtu,
    ),
    tunDnsQueryStrategy: VALID_TUN_DNS_QUERY_STRATEGIES.includes(
      value.tunDnsQueryStrategy as TunDnsQueryStrategy,
    )
      ? (value.tunDnsQueryStrategy as TunDnsQueryStrategy)
      : DEFAULT_PERFORMANCE_SETTINGS.tunDnsQueryStrategy,
    tunKillSwitch: value.tunKillSwitch === true,
    windowsKillSwitchExceptions: value.windowsKillSwitchExceptions === true,
    tunBlockDnsLeaks:
      typeof value.tunBlockDnsLeaks === 'boolean'
        ? value.tunBlockDnsLeaks
        : DEFAULT_PERFORMANCE_SETTINGS.tunBlockDnsLeaks,
    // Only an existing list is authoritative — an empty one means the user
    // cleared the defaults. Settings saved before split tunneling existed carry
    // no list at all and inherit the shipped exclusions.
    bypassDomains: Array.isArray(value.bypassDomains)
      ? normalizeBypassDomains(value.bypassDomains)
      : [...DEFAULT_PERFORMANCE_SETTINGS.bypassDomains],
    bypassIps: Array.isArray(value.bypassIps)
      ? normalizeBypassIps(value.bypassIps)
      : [...DEFAULT_PERFORMANCE_SETTINGS.bypassIps],
    routingMode: VALID_ROUTING_MODES.includes(value.routingMode as RoutingMode)
      ? (value.routingMode as RoutingMode)
      : DEFAULT_PERFORMANCE_SETTINGS.routingMode,
    proxyDomains: normalizeBypassDomains(value.proxyDomains),
    proxyIps: normalizeBypassIps(value.proxyIps),
    proxyApps: normalizeAppEntries(value.proxyApps),
    directApps: normalizeAppEntries(value.directApps),
    pingMethod: VALID_PING_METHODS.includes(value.pingMethod as PingMethod)
      ? (value.pingMethod as PingMethod)
      : DEFAULT_PERFORMANCE_SETTINGS.pingMethod,
    // Missing in settings saved before it existed: not set.
    hysteriaUpMbps: normalizeHysteriaMbps(value.hysteriaUpMbps),
    hysteriaDownMbps: normalizeHysteriaMbps(value.hysteriaDownMbps),
    tlsFragment: VALID_TLS_FRAGMENT_MODES.includes(
      value.tlsFragment as TlsFragmentMode,
    )
      ? (value.tlsFragment as TlsFragmentMode)
      : DEFAULT_PERFORMANCE_SETTINGS.tlsFragment,
    udpNoise:
      typeof value.udpNoise === 'boolean'
        ? value.udpNoise
        : DEFAULT_PERFORMANCE_SETTINGS.udpNoise,
    remoteDnsTransport: VALID_REMOTE_DNS_TRANSPORTS.includes(
      value.remoteDnsTransport as RemoteDnsTransport,
    )
      ? (value.remoteDnsTransport as RemoteDnsTransport)
      : DEFAULT_PERFORMANCE_SETTINGS.remoteDnsTransport,
    fakeDns:
      typeof value.fakeDns === 'boolean'
        ? value.fakeDns
        : DEFAULT_PERFORMANCE_SETTINGS.fakeDns,
    tcpMptcp:
      typeof value.tcpMptcp === 'boolean'
        ? value.tcpMptcp
        : DEFAULT_PERFORMANCE_SETTINGS.tcpMptcp,
    socketMark: Number.isInteger(value.socketMark)
      ? clamp(value.socketMark, 0, SOCKET_MARK_MAX, 0)
      : DEFAULT_PERFORMANCE_SETTINGS.socketMark,
    bindInterface: normalizeNetworkInterfaceName(value.bindInterface),
  };
}
