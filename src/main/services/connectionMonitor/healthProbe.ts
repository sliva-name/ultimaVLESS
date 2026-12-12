import os from 'os';
import { APP_CONSTANTS } from '@/shared/constants';
import type { XrayHealthStatus } from '@/shared/ipc';
import type { ConnectionMode } from '@/shared/types';
import { probeCoreListeners, probeTrafficThroughCore } from '../coreProbe';
import {
  probeDirectInternetConnectivity,
  probeInternetFromLocalAddresses,
} from '../networkProbe';
import { TUN_ADDRESS, TUN_INTERFACE_NAME } from '../tunRoute/constants';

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
 * In TUN mode a plain direct probe is useless: it would be routed through the
 * tunnel itself. An adapter can keep its address while its uplink is gone
 * (Wi-Fi, ISP), so on Windows the probe is bound to the adapters' own
 * addresses and leaves past TUN. Elsewhere a bound socket is still routed by
 * destination only, so the adapter having an address is all we can tell.
 */
export async function isHostInternetUnavailable(
  connectionMode: ConnectionMode,
  platform: NodeJS.Platform = process.platform,
  directBlocked = false,
): Promise<boolean> {
  if (connectionMode !== 'tun') {
    return !(await probeDirectInternetConnectivity());
  }
  const addresses = listHostIpv4Addresses();
  if (addresses.length === 0) {
    return true;
  }
  // A direct probe would be blocked by our own policy and suppress failover.
  if (directBlocked || platform !== 'win32') {
    return false;
  }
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
    signal,
  });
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
