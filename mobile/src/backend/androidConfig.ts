import type { ConnectionMode, PerformanceSettings } from '@/shared/types';
import type { XrayConfig } from '@/shared/xray-types';
import {
  TUN_ADDRESS,
  TUN_IPV6_ADDRESS,
  TUN_IPV6_PREFIX,
  TUN_PREFIX,
} from '@/main/services/tunRoute/constants';
import type { VpnOptions } from '../native/UltimaCore';
import { CORE_PROBE_INBOUND_TAG } from '../platform/coreProbe';

/**
 * What changes when the desktop Xray config runs inside an Android VpnService.
 *
 * Apps are routed by the VpnService itself (allowed / disallowed packages),
 * not by Xray `process` rules: Android hides other apps' sockets from
 * `/proc/net`, so those rules would never match. The app's own package always
 * bypasses the VPN, which keeps Xray's outbound sockets, the probes and the
 * subscription fetches off the tunnel without `protect()` calls.
 */
export interface AndroidRoutingPlan {
  /** Settings the config compiler gets. */
  performanceSettings: PerformanceSettings;
  allowedApps: string[];
  disallowedApps: string[];
}

export function planAndroidRouting(
  perf: PerformanceSettings,
  mode: ConnectionMode,
): AndroidRoutingPlan {
  const directApps = [...perf.directApps];
  const tunnelledApps = perf.proxyApps.filter(
    (app) => !directApps.includes(app),
  );
  const compiled: PerformanceSettings = {
    ...perf,
    proxyApps: [],
    directApps: [],
    // TCP_FASTOPEN_CONNECT is refused on part of the Android kernels and
    // Xray then fails the dial instead of falling back.
    tcpFastOpen: false,
    // Desktop-only socket options: SO_MARK needs root, and the VpnService
    // already keeps the app's own sockets off the tunnel.
    tcpMptcp: false,
    socketMark: 0,
    bindInterface: '',
  };

  if (mode !== 'tun') {
    // Without a VPN nothing tells apps apart, and whatever an app sends to
    // the local proxy was pointed there to be proxied.
    return {
      performanceSettings: {
        ...compiled,
        routingMode: perf.routingMode === 'apps' ? 'all' : perf.routingMode,
      },
      allowedApps: [],
      disallowedApps: [],
    };
  }

  if (perf.routingMode === 'apps' && tunnelledApps.length > 0) {
    // Only the chosen apps enter the tunnel, so inside it everything is
    // theirs: route it like `all` (exclusions and LAN still go direct).
    return {
      performanceSettings: { ...compiled, routingMode: 'all' },
      allowedApps: tunnelledApps,
      disallowedApps: [],
    };
  }

  return {
    performanceSettings: compiled,
    allowedApps: [],
    disallowedApps: directApps,
  };
}

/**
 * TUN fields Android leaves to the VpnService (addresses, routes, DNS).
 * `name` stays: without it Xray picks a free interface name through netlink,
 * which Android 11+ denies to apps ("netlinkrib: permission denied").
 */
const DESKTOP_ONLY_TUN_SETTINGS = [
  'gateway',
  'dns',
  'autoOutboundsInterface',
  'autoSystemRoutingTable',
  'autoSystemWfpBlockLeak',
  'autoSystemDnsToGateway',
];

/**
 * The compiled desktop config, minus what has no place in an app process:
 * the gRPC stats listener (traffic is read in-process) and the TUN settings
 * that would make Xray configure interfaces and routes itself.
 *
 * In VPN mode the core also keeps no loopback listener. Every app on the
 * device shares loopback, the ones the VPN leaves out too, so a local SOCKS
 * or HTTP proxy would take any of them through the server and show them its
 * address (issue #93). Besides the tunnel only the probe socket stays: it
 * lives in the app's private files (`platform/coreProbe.ts`).
 */
export function adaptConfigForAndroid(
  config: XrayConfig,
  mode: ConnectionMode,
): XrayConfig {
  const adapted = structuredClone(config);
  delete adapted.api;
  if (mode === 'tun') {
    adapted.inbounds = (adapted.inbounds ?? []).filter(
      (inbound) =>
        inbound?.protocol === 'tun' || inbound?.tag === CORE_PROBE_INBOUND_TAG,
    );
  }
  for (const inbound of adapted.inbounds ?? []) {
    if (inbound?.protocol !== 'tun' || !inbound.settings) continue;
    const settings = { ...(inbound.settings as Record<string, unknown>) };
    for (const key of DESKTOP_ONLY_TUN_SETTINGS) delete settings[key];
    inbound.settings = settings;
  }
  return adapted;
}

/**
 * IPv6 enters the tunnel only when the DNS strategy hands out AAAA records.
 * An IPv6 tunnel to a server without IPv6 swallows connections: the TUN stack
 * takes the handshake and then nothing answers. Telegram turns to IPv6 after
 * a few failed connects and then hangs on "Connecting…" for its 4–16 s
 * timeout each time. Without an IPv6 address, route or resolver (the remote
 * resolvers are IPv4 only) the VpnService blocks the family instead, and
 * apps fall back to IPv4 at once.
 */
export function buildVpnOptions(
  perf: PerformanceSettings,
  plan: AndroidRoutingPlan,
): VpnOptions {
  const ipv6 = perf.tunDnsQueryStrategy !== 'UseIPv4';
  return {
    mtu: perf.tunMtu,
    ipv4Address: TUN_ADDRESS,
    ipv4Prefix: TUN_PREFIX,
    ipv6Address: ipv6 ? TUN_IPV6_ADDRESS : null,
    ipv6Prefix: TUN_IPV6_PREFIX,
    dnsServers:
      perf.remoteDnsServers.length > 0
        ? [...perf.remoteDnsServers]
        : ['1.1.1.1', '1.0.0.1'],
    allowedApps: plan.allowedApps,
    disallowedApps: plan.disallowedApps,
  };
}
