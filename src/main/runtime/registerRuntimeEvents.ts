import type { VlessConfig } from '@/shared/types';
import { toSafeServer } from '@/shared/serverView';
import { activeServerIdFromState } from '@/main/domain/connection/ConnectionState';
import type { SessionPhase } from '@/shared/ipc';
import { IPC_EVENT_CHANNELS, type IpcEventChannel } from '@/shared/ipc';
import { trayService } from '@/main/services/TrayService';
import type { IpcDependencies } from '@/main/ipc/dependencies';
import type { SnapshotPublisher } from './SnapshotPublisher';
import type { ConnectionRecovery } from './ConnectionRecovery';
import type { HealthFailureEvent } from '@/main/services/ConnectionMonitorService';
import { logger } from '@/main/services/LoggerService';

interface RegisterRuntimeEventsParams {
  deps: IpcDependencies;
  snapshotPublisher: SnapshotPublisher;
  recovery: ConnectionRecovery;
  sendToRenderer: (channel: IpcEventChannel, ...args: unknown[]) => void;
  /** The session went idle: nothing holds a server any more. */
  onSessionEnded?: () => void;
}

function syncTrayAndTrafficForPhase(
  deps: IpcDependencies,
  phase: SessionPhase,
): void {
  if (phase === 'connecting' || phase === 'switching') {
    if (phase === 'connecting') {
      trayService.setConnecting();
    } else {
      trayService.reportSwitching();
    }
    return;
  }

  if (phase === 'disconnecting') {
    return;
  }

  if (phase === 'connected') {
    const serverId = activeServerIdFromState(
      deps.connectionManager.getConnectionState(),
    );
    const server = serverId ? deps.serverRepository.get(serverId) : null;
    if (!server) return;
    trayService.setConnected(server.name, server.ping ?? null);
    deps.trafficStatsService.start(
      Date.now(),
      deps.xrayService.getActivePorts?.()?.api,
    );
    return;
  }

  trayService.setDisconnected();
  deps.trafficStatsService.stop();
}

export function registerRuntimeEvents({
  deps,
  snapshotPublisher,
  recovery,
  sendToRenderer,
  onSessionEnded,
}: RegisterRuntimeEventsParams): void {
  deps.xrayService.removeAllListeners('unexpected-exit');
  deps.xrayService.on('unexpected-exit', (event) => {
    void recovery.handleUnexpectedXrayExit(event.reason);
  });
  deps.xrayService.removeAllListeners('health-changed');
  deps.xrayService.on('health-changed', (healthStatus) => {
    snapshotPublisher.push('process');
    if (healthStatus.state !== 'failed') {
      return;
    }
    const reason =
      healthStatus.lastFailureReason ||
      healthStatus.lastReadinessError ||
      'Xray reported failed health status';
    void Promise.resolve(
      deps.connectionManager.handleRuntimeFailure(reason, {
        localProxyReachable: healthStatus.localProxyReachable,
      }),
    ).catch((error) => {
      logger.error('Runtime', 'Failed to handle Xray health failure', error);
    });
  });

  deps.connectionManager.removeAllListeners('policy-changed');
  deps.connectionManager.on('policy-changed', () => {
    snapshotPublisher.push('connection');
  });

  deps.conflictingAppsService.removeAllListeners('tun-check-changed');
  deps.conflictingAppsService.on('tun-check-changed', () => {
    snapshotPublisher.push('conflicts');
  });

  deps.appRecoveryService.removeAllListeners('changed');
  deps.appRecoveryService.on('changed', () => {
    snapshotPublisher.push('recovery');
  });

  deps.connectionMonitorService.removeAllListeners('health-failure');
  deps.connectionMonitorService.on(
    'health-failure',
    (event: HealthFailureEvent) => {
      void Promise.resolve(
        deps.connectionManager.handleHealthFailure(event),
      ).catch((error) => {
        logger.error('Runtime', 'Failed to handle health failure', error);
      });
    },
  );

  deps.connectionManager.removeAllListeners('phase-changed');
  deps.connectionManager.removeAllListeners('state-changed');
  deps.connectionManager.on('phase-changed', (phase: SessionPhase) => {
    snapshotPublisher.push('connection');
    syncTrayAndTrafficForPhase(deps, phase);
    // Other VPN software is the usual reason TUN connects to nothing; look
    // for it on every TUN attempt and again when one fails.
    if (
      (phase === 'connecting' || phase === 'failed') &&
      deps.configService.getConnectionMode() === 'tun'
    ) {
      deps.conflictingAppsService.startTunCheck();
    }
    // Latencies are not probed while a session holds the stack; once it is
    // released the figures shown are whatever the session started with.
    deps.pingRefresh.handleSessionPhase(phase);
    if (phase === 'idle') {
      onSessionEnded?.();
    }
  });

  deps.pingRefresh.removeAllListeners('changed');
  deps.pingRefresh.on('changed', ({ immediate }) => {
    snapshotPublisher.push('ping', { immediate });
  });

  deps.trafficStatsService.removeAllListeners('snapshot');
  deps.trafficStatsService.on('snapshot', () => {
    snapshotPublisher.push('traffic');
  });
  deps.trafficStatsService.removeAllListeners('stopped');
  deps.trafficStatsService.on('stopped', () => {
    snapshotPublisher.push('traffic');
  });

  deps.appUpdaterService.removeAllListeners('status');
  deps.appUpdaterService.on('status', (status) => {
    sendToRenderer(IPC_EVENT_CHANNELS.updateStatus, status);
  });
  deps.appUpdaterService.setConnectionBusyGetter(() =>
    deps.connectionManager.isBusy(),
  );

  const monitorEvents = [
    'connected',
    'disconnected',
    'error',
    'blocked',
    'switching',
  ] as const;
  for (const eventName of monitorEvents) {
    deps.connectionMonitorService.on(eventName, (event) => {
      const safeEvent = { ...event };
      if (safeEvent.server) {
        safeEvent.server = toSafeServer(safeEvent.server) as VlessConfig;
      }
      sendToRenderer(IPC_EVENT_CHANNELS.connectionMonitorEvent, safeEvent);
      if (eventName === 'error') {
        snapshotPublisher.push('health');
        const message =
          (event as { error?: string; message?: string }).error ??
          (event as { message?: string }).message ??
          '';
        if (message) {
          trayService.reportError(message);
        }
      }
    });
  }
}
