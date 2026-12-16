import os from 'os';
import { APP_CONSTANTS } from '@/shared/constants';
import type { XrayHealthStatus } from '@/shared/ipc';
import type { ConnectionMode } from '@/shared/types';
import { probeCoreListeners, probeTrafficThroughCore } from '../coreProbe';
import {
  probeDirectInternetConnectivity,
  probeInternetFromLocalAddresses,
} from '../networkProbe';
import { TUN_ADDRESS, TUN_INTERFACE_NAME, TUN_IPV6_ADDRESS } from '../tunRoute/constants';
import { tunRouteService } from '../TunRouteService';

export type ConnectionHealthProbeResult =
  | {
      type: 'xray-failed';
      localProxyReachable: boolean;
      failureReason: string;
      xrayState: XrayHealthStatus;
    }
  | {
      type: 'local-proxy-failed';
      localProxyReachable: false;
      failureReason: string;
      xrayState: XrayHealthStatus;
    }
  | {
      type: 'tunnel-failed';
      localProxyReachable: true;
      failureReason: string;
    }
  | {
      type: 'host-offline';
      localProxyReachable: true;
      failureReason: string;
    }
  | {
      type: 'healthy';
      localProxyReachable: true;
    };

interface TunnelProbeOptions {
  stage?: 'periodic' | 'recheck';
  timeoutMs: number;
  attempts: number;
  gapMs: number;
}

interface RunConnectionHealthProbeOptions {
  directBlocked?: boolean;
  getXrayHealthStatus: () => XrayHealthStatus;
  connectionMode: ConnectionMode;
  tunnelProbe?: TunnelProbeOptions;
  ports?: { socks: number; http: number };
  signal?: AbortSignal;
}

/**
 * IPv4 addresses of the non-TUN adapters. When the physical link drops,
 * Windows removes the DHCP address (or falls back to APIPA 169.254.x.x).
 */
export function listHostIpv4Addresses(): string[] {
  const result: string[] = [];
  const interfaces = os.networkInterfaces();
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!addresses || name.startsWith(TUN_INTERFACE_NAME)) {
      continue;
    }
    for (const address of addresses) {
      if (
        address.family === 'IPv4' &&
        !address.internal &&
        !address.address.startsWith('169.254.') &&
        address.address !== TUN_ADDRESS
      ) {
        result.push(address.address);
      }
    }
  }
  return result;
}

function getXrayFailureReason(xrayState: XrayHealthStatus): string {
  return (
    xrayState.lastFailureReason ||
    xrayState.lastReadinessError ||
    'Xray reported failed health status'
  );
}

/**
 * A plain probe in TUN mode would use the tunnel itself. On Windows we
 * normally bind probes to the adapters' own addresses. Under Kill Switch
 * only local route information is available. Other platforms use addresses
 * alone because binding a socket there does not bypass the tunnel.
 */
export async function isHostInternetUnavailable(
  connectionMode: ConnectionMode,
  platform: NodeJS.Platform = process.platform,
  directBlocked = false,
): Promise<boolean> {
  if (connectionMode !== 'tun') {
    // A settings change must not turn a protected recheck into a direct probe.
    if (directBlocked) return true;
    return !(await probeDirectInternetConnectivity());
  }
  if (platform === 'linux' && directBlocked) {
    return !(await tunRouteService.hasLinuxUplink());
  }
  if (platform === 'darwin') {
    // utun and local sharing interfaces can outlive the last physical link.
    return !Object.entries(os.networkInterfaces()).some(
      ([name, addresses]) =>
        /^(en|ppp|pdp_ip)\d+$/.test(name) &&
        addresses?.some(
          (a) =>
            !a.internal &&
            (a.family === 'IPv4'
              ? !a.address.startsWith('169.254.') && a.address !== TUN_ADDRESS
              : !/^fe[89ab]/i.test(a.address)),
        ),
    );
  }
  const addresses = listHostIpv4Addresses();
  if (platform === 'win32' && directBlocked) {
    // A direct probe would hit our own block. Require a route on a current
    // non-TUN address instead, including on hosts with only IPv6.
    if (addresses.length) {
      const uplink = await tunRouteService.getUplinkAddress();
      if (uplink && addresses.includes(uplink)) return false;
    }
    const ipv6Addresses = Object.entries(os.networkInterfaces()).flatMap(
      ([name, entries]) => name.startsWith(TUN_INTERFACE_NAME) ? [] :
        (entries ?? []).filter((a) => a.family === 'IPv6' && !a.internal &&
          !/^fe[89ab]/i.test(a.address) && a.address !== TUN_IPV6_ADDRESS)
          .map((a) => a.address.toLowerCase()),
    );
    if (!ipv6Addresses.length) return true;
    const uplink = await tunRouteService.getUplinkAddress('IPv6');
    return !uplink || !ipv6Addresses.includes(uplink.toLowerCase());
  }
  if (addresses.length === 0) return true;
  if (platform !== 'win32') return false;
  return !(await probeInternetFromLocalAddresses(addresses));
}

export async function runConnectionHealthProbe({
  getXrayHealthStatus,
  directBlocked,
  connectionMode,
  tunnelProbe,
  ports,
  signal,
}: RunConnectionHealthProbeOptions): Promise<ConnectionHealthProbeResult> {
  const corePorts = {
    socks: ports?.socks ?? APP_CONSTANTS.PORTS.SOCKS,
    http: ports?.http ?? APP_CONSTANTS.PORTS.HTTP,
  };
  const initialXrayState = getXrayHealthStatus();
  if (initialXrayState.state === 'failed') {
    return {
      type: 'xray-failed',
      localProxyReachable: initialXrayState.localProxyReachable === true,
      failureReason: getXrayFailureReason(initialXrayState),
      xrayState: initialXrayState,
    };
  }

  if (!(await probeCoreListeners(corePorts, 1500, signal))) {
    const xrayState = getXrayHealthStatus();
    return {
      type: 'local-proxy-failed',
      localProxyReachable: false,
      failureReason:
        xrayState.lastReadinessError || 'Local proxy listeners are unreachable',
      xrayState,
    };
  }

  const tunnelOk = await probeTrafficThroughCore(corePorts, {
    timeoutMs: tunnelProbe?.timeoutMs ?? 10_000,
    attempts: tunnelProbe?.attempts ?? 3,
    gapMs: tunnelProbe?.gapMs ?? 350,
    stage: tunnelProbe?.stage,
    signal,
  });
  signal?.throwIfAborted();
  if (!tunnelOk) {
    const hostOffline = await isHostInternetUnavailable(
      connectionMode,
      process.platform,
      directBlocked,
    );
    if (hostOffline) {
      return {
        type: 'host-offline',
        localProxyReachable: true,
        failureReason:
          'Host internet connectivity is unavailable; auto-switch is deferred',
      };
    }

    return {
      type: 'tunnel-failed',
      localProxyReachable: true,
      failureReason:
        'Remote endpoint check via proxy failed after retries (tunnel may be slow or blocked)',
    };
  }

  return {
    type: 'healthy',
    localProxyReachable: true,
  };
}
