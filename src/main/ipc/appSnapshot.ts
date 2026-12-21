import { IpcMainInvokeEvent, ipcMain } from 'electron';
import {
  AppSnapshot,
  IPC_INVOKE_CHANNELS,
  type AppHealthSnapshot,
  type AppSessionSnapshot,
} from '@/shared/ipc';
import {
  activeServerIdFromState,
  lastErrorFromState,
} from '@/main/domain/connection/ConnectionState';
import { toSafeServerList } from '@/shared/serverView';
import { isServerPublicOutboundCompatible } from '@/main/services/configGenerator/outboundCompat';
import { IpcDependencies } from './dependencies';

export function buildSessionSnapshot(
  deps: IpcDependencies,
): AppSessionSnapshot {
  const connectionState = deps.connectionManager.getConnectionState();
  return {
    phase: deps.connectionManager.getPhase(),
    killSwitch: deps.connectionManager.getKillSwitchStatus?.(),
    activeServerId: activeServerIdFromState(connectionState),
    lastError: lastErrorFromState(connectionState),
    blockedServerIds: deps.connectionManager.getBlockedServerIds(),
  };
}

export function buildHealthSnapshot(deps: IpcDependencies): AppHealthSnapshot {
  const probe = deps.connectionMonitorService.getStatus();
  return {
    lastHealthState: probe.lastHealthState,
    lastHealthFailureReason: probe.lastHealthFailureReason,
    lastHealthCheckAt: probe.lastHealthCheckAt,
    localProxyReachable: probe.localProxyReachable,
  };
}

export interface AppSnapshotCatalogSlices {
  servers?: AppSnapshot['servers'];
  subscriptions?: AppSnapshot['subscriptions'];
}

export function buildAppSnapshot(
  deps: IpcDependencies,
  catalog?: AppSnapshotCatalogSlices,
): AppSnapshot {
  const connectionState = deps.connectionManager.getConnectionState();
  const activeServerId = activeServerIdFromState(connectionState);
  const selectedServerId =
    deps.configService.getSelectedServerId() ?? activeServerId;
  const session = buildSessionSnapshot(deps);
  return {
    servers:
      catalog?.servers ??
      toSafeServerList(deps.serverRepository.list(), (server, safe) =>
        isServerPublicOutboundCompatible(server)
          ? safe
          : { ...safe, outboundCompatible: false },
      ),
    subscriptions: catalog?.subscriptions ?? deps.subscriptionRepository.list(),
    selectedServerId,
    connectionMode: deps.configService.getConnectionMode(),
    session,
    health: buildHealthSnapshot(deps),
    process: deps.xrayService.getHealthStatus(),
    recovery: deps.appRecoveryService.getStatus(),
    autoSwitchingEnabled: deps.connectionManager.getAutoSwitchingEnabled(),
    traffic: deps.trafficStatsService.getLastSnapshot(),
    pingRefreshInProgress: deps.pingRefresh.isRunning(),
    tunConflicts: deps.conflictingAppsService.getTunCheck(),
  };
}

export function registerAppSnapshotHandler({
  deps,
  assertTrustedSender,
}: {
  deps: IpcDependencies;
  assertTrustedSender: (event: IpcMainInvokeEvent) => void;
}): void {
  ipcMain.handle(
    IPC_INVOKE_CHANNELS.getAppSnapshot,
    (event: IpcMainInvokeEvent) => {
      assertTrustedSender(event);
      return buildAppSnapshot(deps);
    },
  );
}
