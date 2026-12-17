import type { ConnectionMode, VlessConfig } from '@/shared/types';
import type { ConfigService } from '@/main/services/ConfigService';
import type { SystemProxyService } from '@/main/services/SystemProxyService';
import type {
  TunRouteService,
  TunRoutingPlan,
} from '@/main/services/TunRouteService';
import type { XrayStartOptions } from '@/main/services/XrayService';
import { isLinuxIpv6Available } from '@/main/services/tunRoute/linuxIpv6';
import { bindProxyEndpointToIp } from './bindProxyEndpoint';
import type { ConnectionSpec } from './ConnectionSpec';
import type { DesktopKillSwitch } from '@/main/services/DesktopKillSwitch';

export interface PreparedConnection {
  spec: ConnectionSpec;
  server: VlessConfig;
  xrayOptions?: XrayStartOptions;
  routingPlan?: TunRoutingPlan;
  guardedEndpoint?: VlessConfig;
}

export interface NetworkModeRuntime {
  readonly mode: ConnectionMode;
  prepare(spec: ConnectionSpec): Promise<PreparedConnection>;
  activate(prepared: PreparedConnection, corePid?: number): Promise<void>;
  deactivate(): Promise<void>;
}

export function createProxyNetworkRuntime(
  proxyService: Pick<SystemProxyService, 'enable' | 'disable'>,
): NetworkModeRuntime {
  return {
    mode: 'proxy',
    async prepare(spec: ConnectionSpec): Promise<PreparedConnection> {
      return { spec, server: spec.server };
    },
    async activate(prepared: PreparedConnection): Promise<void> {
      await proxyService.enable(
        prepared.spec.ports.http,
        prepared.spec.ports.socks,
      );
    },
    async deactivate(): Promise<void> {
      await proxyService.disable();
    },
  };
}

export function createTunNetworkRuntime(
  routeService: Pick<TunRouteService, 'prepareRoutingPlan'>,
  configService: Pick<ConfigService, 'getPerformanceSettings'>,
  platform: NodeJS.Platform = process.platform,
  guard?: Pick<DesktopKillSwitch, 'resolve' | 'authorize'>,
  chainVia?: (server: VlessConfig) => VlessConfig | undefined,
): NetworkModeRuntime {
  return {
    mode: 'tun',
    async prepare(spec: ConnectionSpec): Promise<PreparedConnection> {
      const perf = configService.getPerformanceSettings();
      if (spec.protectTun) {
        if (
          (platform !== 'win32' &&
            platform !== 'linux' &&
            platform !== 'darwin') ||
          !guard ||
          !chainVia
        )
          throw new Error('Kill Switch unavailable');
        const via = chainVia(spec.server);
        const hop = via ?? spec.server;
        const guardedExceptions =
          platform === 'win32' &&
          perf.windowsKillSwitchExceptions &&
          (perf.bypassIps.length ||
            perf.bypassDomains.length ||
            perf.directApps.length)
            ? {
                bypassIps: [...perf.bypassIps],
                bypassDomains: [...perf.bypassDomains],
                directApps: [...perf.directApps],
              }
            : undefined;
        if (guardedExceptions && (spec.server.rawConfig || via?.rawConfig)) {
          throw new Error(
            'Kill Switch exceptions require a structured server profile. Disable exceptions for raw JSON.',
          );
        }
        const ip = await guard.resolve(hop.address, perf.remoteDnsServers);
        const endpoint = bindProxyEndpointToIp(hop, ip, true);
        const routingPlan =
          platform === 'win32'
            ? await routeService.prepareRoutingPlan(endpoint)
            : undefined;
        await guard.authorize('allow', endpoint);
        return {
          spec,
          server: via ? spec.server : endpoint,
          guardedEndpoint: endpoint,
          routingPlan,
          xrayOptions: {
            outboundInterface: routingPlan?.outboundInterface || undefined,
            guardedVia: via ? endpoint : null,
            guardedExceptions,
            tunIpv6: platform === 'linux' ? isLinuxIpv6Available() : undefined,
            tunSplitDefaultRoute: platform === 'linux',
            // The platform's traffic policy also covers DNS.
            blockDnsLeaks: false,
          },
        };
      }
      const routingPlan =
        platform === 'win32'
          ? await routeService.prepareRoutingPlan(spec.server)
          : undefined;
      const server = routingPlan?.proxyIps[0]
        ? bindProxyEndpointToIp(spec.server, routingPlan.proxyIps[0])
        : spec.server;

      return {
        spec,
        server,
        routingPlan,
        xrayOptions: {
          outboundInterface: routingPlan?.outboundInterface || undefined,
          blockDnsLeaks: platform === 'win32' && perf.tunBlockDnsLeaks === true,
          tunIpv6: platform === 'linux' ? isLinuxIpv6Available() : undefined,
          tunSplitDefaultRoute: platform === 'linux',
        },
      };
    },
    // macOS owns the provider routes. Xray manages them on other desktops.
    async activate(prepared, corePid): Promise<void> {
      if (prepared.guardedEndpoint) {
        if (!guard) throw new Error('Kill Switch unavailable');
        const split = !!prepared.xrayOptions?.guardedExceptions;
        if (split && !corePid)
          throw new Error('Kill Switch: no active Xray process');
        await guard.authorize(
          'attach',
          prepared.guardedEndpoint,
          split ? corePid : undefined,
        );
      }
    },
    async deactivate(): Promise<void> {},
  };
}
