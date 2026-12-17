import {
  ConnectionMode,
  DEFAULT_PERFORMANCE_SETTINGS,
  PerformanceSettings,
  VlessConfig,
} from '@/shared/types';
import type { RuntimePorts } from '@/shared/constants';
import { XrayConfig } from '@/shared/xray-types';
import { XrayConfigPipeline } from './XrayConfigPipeline';
import { attachChain } from './configGenerator/chain';

export interface XrayRuntimeContext {
  logPath: string;
  connectionMode: ConnectionMode;
  outboundInterface?: string;
  blockDnsLeaks?: boolean;
  tunIpv6?: boolean;
  tunSplitDefaultRoute?: boolean;
  autoSystemDnsToGateway?: boolean;
  performanceSettings?: PerformanceSettings;
  ports?: RuntimePorts;
  /** The server `profile` is reached through (a proxy chain), if any. */
  via?: VlessConfig;
  /** The default firewall policy restricts the uplink to the VPN endpoint. */
  killSwitch?: boolean;
  guardedExceptions?: Pick<
    PerformanceSettings,
    'bypassDomains' | 'bypassIps' | 'directApps'
  >;
}

export class XrayConfigCompiler {
  public static compile(
    profile: VlessConfig,
    runtime: XrayRuntimeContext,
  ): XrayConfig {
    const context = this.withDefaults(runtime);
    const baseConfig = this.createBaseConfig(profile, context);
    if (context.via) {
      // Built in the same mode, so its socket options match the connection.
      attachChain(baseConfig, this.createBaseConfig(context.via, context));
    }
    return this.validateXrayConfig(baseConfig);
  }

  private static withDefaults(runtime: XrayRuntimeContext): XrayRuntimeContext {
    const perf = runtime.performanceSettings ?? DEFAULT_PERFORMANCE_SETTINGS;
    return {
      ...runtime,
      performanceSettings:
        runtime.killSwitch && runtime.connectionMode === 'tun'
          ? {
              ...perf,
              routingMode: 'all',
              bypassDomains: runtime.guardedExceptions?.bypassDomains ?? [],
              bypassIps: runtime.guardedExceptions?.bypassIps ?? [],
              directApps: runtime.guardedExceptions?.directApps ?? [],
            }
          : perf,
    };
  }

  private static createBaseConfig(
    profile: VlessConfig,
    runtime: XrayRuntimeContext,
  ): XrayConfig {
    return XrayConfigPipeline.generate(
      profile,
      runtime.logPath,
      runtime.connectionMode,
      {
        outboundInterface: runtime.outboundInterface,
        blockDnsLeaks: runtime.blockDnsLeaks,
        tunIpv6: runtime.tunIpv6,
        tunSplitDefaultRoute: runtime.tunSplitDefaultRoute,
        autoSystemDnsToGateway: runtime.autoSystemDnsToGateway,
        performanceSettings: runtime.performanceSettings,
        ports: runtime.ports,
        guardedSplit:
          !!runtime.killSwitch &&
          runtime.connectionMode === 'tun' &&
          !!runtime.guardedExceptions,
      },
    );
  }

  private static validateXrayConfig(config: XrayConfig): XrayConfig {
    if (!Array.isArray(config.inbounds)) {
      throw new Error('Compiled Xray config must include inbounds');
    }
    if (!Array.isArray(config.outbounds) || config.outbounds.length === 0) {
      throw new Error('Compiled Xray config must include outbounds');
    }
    return config;
  }
}
