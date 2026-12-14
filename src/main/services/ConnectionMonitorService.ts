import { VlessConfig } from '@/shared/types';
import { logger } from './LoggerService';
import { configService } from './ConfigService';
import { EventEmitter } from 'events';
import { app } from 'electron';
import path from 'path';
import { extractBlockingErrors, isBlockingErrorText } from './blockingErrors';
import { xrayService } from './XrayService';
import { ConnectionHealthState } from '@/shared/ipc';
import {
  runConnectionHealthProbe,
  type ConnectionHealthProbeResult,
} from './connectionMonitor/healthProbe';
import { XrayLogCursor } from './connectionMonitor/xrayLogCursor';
import { CONNECTION_MONITOR_TIMING } from './connectionMonitor/timing';
import { HealthCheckGate } from '@/main/runtime/healthCheckGate';
import { desktopKillSwitch } from './killSwitch';

export interface ConnectionStatus {
  probeArmed: boolean;
  currentServer: VlessConfig | null;
  lastHealthCheckAt: number | null;
  lastHealthState: ConnectionHealthState;
  lastHealthFailureReason: string | null;
  localProxyReachable: boolean | null;
}

interface InternalConnectionStatus {
  probeArmed: boolean;
  currentServer: VlessConfig | null;
  lastHealthCheckAt: number | null;
  lastHealthState: ConnectionHealthState;
  lastHealthFailureReason: string | null;
  localProxyReachable: boolean | null;
}

interface RecordErrorOptions {
  forceBlocking?: boolean;
}

export interface ConnectionEvent {
  type: 'connected' | 'disconnected' | 'error' | 'blocked' | 'switching';
  server: VlessConfig | null;
  error?: string;
  message?: string;
}

export interface HealthFailureEvent {
  server: VlessConfig;
  reason: string;
  blocking: boolean;
  /** A failed HTTP round needs confirmation before blaming the server. */
  tunnelProbe?: boolean;
  runtimeStopped?: boolean;
}

/** Outcome of the last probe of the current server before an auto-switch. */
export type PreSwitchRecheck =
  'still-failing' | 'recovered' | 'host-offline' | 'inconclusive';

/**
 * Health monitor: probe → events. It does not switch servers or tear down
 * the network stack. ConnectionManager owns those decisions.
 */
export class ConnectionMonitorService extends EventEmitter {
  private status: InternalConnectionStatus;
  private checkInterval: NodeJS.Timeout | null = null;
  private initialHealthCheckTimer: NodeJS.Timeout | null = null;
  private checkIntervalMs: number =
    CONNECTION_MONITOR_TIMING.healthCheckIntervalMs;
  private xrayLogCursor: XrayLogCursor;
  private sessionAbort: AbortController | null = null;
  private readonly healthCheckGate = new HealthCheckGate();
  private rechecking?: AbortSignal;
  private tunnelProbeFailStreak: number = 0;
  private localProxyFailStreak: number = 0;
  private static readonly TUNNEL_PROBE_STREAK_BEFORE_NOTIFY =
    CONNECTION_MONITOR_TIMING.tunnelProbeStreakBeforeAction;
  private static readonly LOCAL_PROXY_STREAK_BEFORE_NOTIFY =
    CONNECTION_MONITOR_TIMING.localProxyStreakBeforeNotify;

  constructor() {
    super();
    this.status = {
      probeArmed: false,
      currentServer: null,
      lastHealthCheckAt: null,
      lastHealthState: 'idle',
      lastHealthFailureReason: null,
      localProxyReachable: null,
    };

    const userDataPath = app.getPath('userData');
    this.xrayLogCursor = new XrayLogCursor(path.join(userDataPath, 'xray.log'));

    logger.info('ConnectionMonitorService', 'Initialized');
  }

  public startMonitoring(server: VlessConfig): void {
    logger.info('ConnectionMonitorService', 'Starting monitoring', {
      serverName: server.name,
      serverAddress: server.address,
    });

    this.replaceSession();
    this.status.currentServer = server;
    this.status.probeArmed = true;
    this.status.lastHealthCheckAt = null;
    this.status.lastHealthState = 'idle';
    this.status.lastHealthFailureReason = null;
    this.status.localProxyReachable = null;
    this.tunnelProbeFailStreak = 0;
    this.localProxyFailStreak = 0;
    this.resetLogCursorToFileEnd();
    this.startPeriodicCheck(this.sessionAbort!.signal);

    this.emit('connected', {
      type: 'connected',
      server,
      message: `Connected to ${server.name}`,
    } as ConnectionEvent);
  }

  public stopMonitoring(
    options: { message?: string; preserveLastError?: boolean } = {},
  ): void {
    const { message = 'Monitoring stopped', preserveLastError = false } =
      options;
    this.replaceSession();
    this.healthCheckGate.reset();
    logger.info('ConnectionMonitorService', 'Stopping monitoring');

    this.status.probeArmed = false;
    this.status.currentServer = null;
    this.status.localProxyReachable = null;
    this.tunnelProbeFailStreak = 0;
    this.localProxyFailStreak = 0;
    this.status.lastHealthState = 'idle';
    if (!preserveLastError) {
      this.status.lastHealthFailureReason = null;
    }

    this.emit('disconnected', {
      type: 'disconnected',
      server: null,
      message,
    } as ConnectionEvent);
  }

  /**
   * Drop in-flight and periodic probes without emitting `disconnected`.
   * Session stays in `switching`; a later `startMonitoring` re-arms.
   */
  public pauseProbes(): void {
    if (!this.status.probeArmed && !this.checkInterval && !this.sessionAbort) {
      return;
    }
    this.replaceSession();
    this.status.probeArmed = false;
    this.tunnelProbeFailStreak = 0;
    this.localProxyFailStreak = 0;
  }

  public notifySwitching(server: VlessConfig, fromName?: string): void {
    this.pauseProbes();
    this.status.currentServer = server;
    this.emit('switching', {
      type: 'switching',
      server,
      message: fromName
        ? `Switching from ${fromName} to ${server.name}`
        : `Switching to ${server.name}`,
    } as ConnectionEvent);
  }

  public setProbeTarget(server: VlessConfig | null): void {
    this.status.currentServer = server;
  }

  public handleCriticalConnectionFailure(
    error: string,
    options: { localProxyReachable?: boolean | null } = {},
  ): boolean {
    if (!this.status.probeArmed || !this.status.currentServer) {
      return false;
    }

    if ('localProxyReachable' in options) {
      this.status.localProxyReachable = options.localProxyReachable ?? null;
    }
    this.status.lastHealthCheckAt = Date.now();
    this.tunnelProbeFailStreak = 0;
    this.localProxyFailStreak = 0;

    return this.recordError(error, this.status.currentServer, {
      forceBlocking: true,
    });
  }

  public recordError(
    error: string,
    server?: VlessConfig,
    options: RecordErrorOptions = {},
  ): boolean {
    const targetServer = server || this.status.currentServer;
    const isBlocking = options.forceBlocking || this.isBlockingError(error);

    logger.error('ConnectionMonitorService', 'Connection error detected', {
      error,
      server: targetServer?.name,
      serverAddress: targetServer?.address,
    });

    this.status.lastHealthState = isBlocking ? 'failed' : 'degraded';
    this.status.lastHealthFailureReason = error;

    if (!targetServer) {
      return false;
    }

    this.emit('error', {
      type: 'error',
      server: targetServer,
      error,
      message: `Connection error: ${error}`,
    } as ConnectionEvent);

    if (!isBlocking) {
      return false;
    }

    this.emit('health-failure', {
      server: targetServer,
      reason: error,
      blocking: true,
    } satisfies HealthFailureEvent);
    return true;
  }

  public triggerImmediateHealthCheck(reason: string): void {
    if (!this.status.probeArmed || !this.status.currentServer) {
      return;
    }
    const signal = this.sessionAbort?.signal;
    if (!signal || signal.aborted) {
      return;
    }
    logger.info('ConnectionMonitorService', 'Forcing immediate health check', {
      reason,
      deferred: this.healthCheckGate.isInFlight,
    });
    this.healthCheckGate.request(() => this.checkConnectionHealth(signal));
  }

  /**
   * One more probe of the current server right before an auto-switch. A
   * stall that has already cleared, or a host that lost its own uplink, is
   * not the server's fault; both reset the failure streak so a later outage
   * is counted from scratch. With probes disarmed there is nothing to
   * contradict the earlier failure, so it stands.
   */
  public async recheckBeforeSwitch(): Promise<PreSwitchRecheck> {
    const signal = this.sessionAbort?.signal;
    if (!signal) {
      return 'still-failing';
    }
    const isStale = () =>
      signal.aborted || !this.status.probeArmed || !this.status.currentServer;
    if (isStale()) {
      return 'still-failing';
    }

    this.rechecking = signal;
    let probeResult: ConnectionHealthProbeResult;
    try {
      probeResult = await this.runProbe(
        signal,
        CONNECTION_MONITOR_TIMING.preSwitchRecheckAttempts,
        'recheck',
      );
    } catch {
      if (!isStale()) {
        this.tunnelProbeFailStreak = 0;
        this.localProxyFailStreak = 0;
        this.status.lastHealthState = 'degraded';
        logger.warn(
          'ConnectionMonitorService',
          'Recheck inconclusive, retaining current session',
        );
      }
      return 'inconclusive';
    } finally {
      if (this.rechecking === signal) this.rechecking = undefined;
    }
    if (isStale()) {
      return 'still-failing';
    }
    this.status.lastHealthCheckAt = Date.now();
    this.status.localProxyReachable = probeResult.localProxyReachable;

    if (probeResult.type === 'healthy') {
      this.localProxyFailStreak = 0;
      this.tunnelProbeFailStreak = 0;
      this.status.lastHealthState = 'healthy';
      this.status.lastHealthFailureReason = null;
      return 'recovered';
    }
    if (probeResult.type === 'host-offline') {
      this.tunnelProbeFailStreak = 0;
      this.status.lastHealthState = 'degraded';
      this.status.lastHealthFailureReason = probeResult.failureReason;
      return 'host-offline';
    }
    return 'still-failing';
  }

  /**
   * Probe/diagnostic fact. Does not emit health-failure — ConnectionManager
   * owns policy for session death.
   */
  public noteFailure(
    error: string,
    options: { localProxyReachable?: boolean | null } = {},
  ): void {
    if ('localProxyReachable' in options) {
      this.status.localProxyReachable = options.localProxyReachable ?? null;
    }
    this.status.lastHealthState = 'failed';
    this.status.lastHealthFailureReason = error;
    this.status.lastHealthCheckAt = Date.now();
    if (this.status.currentServer) {
      this.emit('error', {
        type: 'error',
        server: this.status.currentServer,
        error,
        message: `Connection error: ${error}`,
      } as ConnectionEvent);
    }
  }

  private replaceSession(): void {
    this.healthCheckGate.reset();
    this.sessionAbort?.abort();
    this.sessionAbort = new AbortController();
    if (this.checkInterval) {
      clearInterval(this.checkInterval);
      this.checkInterval = null;
    }
    if (this.initialHealthCheckTimer) {
      clearTimeout(this.initialHealthCheckTimer);
      this.initialHealthCheckTimer = null;
    }
  }

  private isBlockingError(error: string): boolean {
    return isBlockingErrorText(error);
  }

  private startPeriodicCheck(signal: AbortSignal): void {
    const runCheck = () => {
      this.healthCheckGate.request(() => this.checkConnectionHealth(signal));
    };

    this.initialHealthCheckTimer = setTimeout(() => {
      this.initialHealthCheckTimer = null;
      if (signal.aborted || !this.status.probeArmed) {
        return;
      }
      runCheck();
      if (signal.aborted || !this.status.probeArmed) {
        return;
      }
      this.checkInterval = setInterval(runCheck, this.checkIntervalMs);
    }, CONNECTION_MONITOR_TIMING.healthCheckInitialDelayMs);
  }

  private async checkConnectionHealth(signal: AbortSignal): Promise<void> {
    // A six-second recheck can overlap the next periodic tick.
    if (this.rechecking === signal) return;
    if (!this.status.probeArmed || !this.status.currentServer) {
      return;
    }
    if (signal.aborted) {
      return;
    }

    const isStale = () =>
      signal.aborted || !this.status.probeArmed || !this.status.currentServer;

    try {
      this.status.lastHealthCheckAt = Date.now();
      const probeResult = await this.runProbe(
        signal,
        CONNECTION_MONITOR_TIMING.healthTunnelProbeAttempts,
      );
      if (isStale()) {
        return;
      }
      this.status.localProxyReachable = probeResult.localProxyReachable;

      if (probeResult.type === 'xray-failed') {
        logger.warn('ConnectionMonitorService', 'Xray health reported failed', {
          failureReason: probeResult.failureReason,
        });
        this.handleCriticalConnectionFailure(probeResult.failureReason, {
          localProxyReachable: probeResult.localProxyReachable,
        });
        return;
      }

      if (probeResult.type === 'local-proxy-failed') {
        this.tunnelProbeFailStreak = 0;
        this.localProxyFailStreak += 1;
        const { failureReason, xrayState } = probeResult;

        this.status.lastHealthState =
          xrayState.state === 'failed' ? 'failed' : 'degraded';
        this.status.lastHealthFailureReason = failureReason;

        logger.warn('ConnectionMonitorService', 'Local proxy probe failed', {
          streak: this.localProxyFailStreak,
          failureReason,
          xrayState: xrayState.state,
        });

        const shouldForce =
          xrayState.state === 'failed' ||
          this.localProxyFailStreak >=
            ConnectionMonitorService.LOCAL_PROXY_STREAK_BEFORE_NOTIFY;

        if (shouldForce) {
          this.handleCriticalConnectionFailure(failureReason, {
            localProxyReachable: false,
          });
        }
        return;
      }

      this.localProxyFailStreak = 0;
      if (probeResult.type === 'host-offline') {
        this.tunnelProbeFailStreak = 0;
        this.status.lastHealthState = 'degraded';
        this.status.lastHealthFailureReason = probeResult.failureReason;
        logger.warn(
          'ConnectionMonitorService',
          'Host internet connectivity unavailable; auto-switch deferred',
        );
        return;
      }

      if (probeResult.type === 'tunnel-failed') {
        const { failureReason } = probeResult;
        this.tunnelProbeFailStreak += 1;
        this.status.lastHealthState = 'degraded';
        this.status.lastHealthFailureReason = failureReason;
        logger.warn('ConnectionMonitorService', 'HTTP tunnel probe failed', {
          streak: this.tunnelProbeFailStreak,
        });
        if (
          this.tunnelProbeFailStreak ===
          ConnectionMonitorService.TUNNEL_PROBE_STREAK_BEFORE_NOTIFY
        ) {
          // Keep the tunnel up and the tray out of the failed state during
          // confirmation, even when there is no alternate server.
          this.emit('health-failure', {
            server: this.status.currentServer,
            reason: failureReason,
            blocking: true,
            tunnelProbe: true,
          } satisfies HealthFailureEvent);
        }
        return;
      }

      this.tunnelProbeFailStreak = 0;
      logger.debug('ConnectionMonitorService', 'HTTP tunnel probe passed');

      const logLines = await this.readNewLogLines(50);
      if (isStale()) {
        return;
      }
      const errors = this.analyzeLogForErrors(logLines);

      if (errors.length > 0) {
        // The probe has just gone through this server, so these are failures
        // of single requests, not a dead tunnel: report them, and leave
        // switching (or, with auto-switch off, disconnecting) to failed probes.
        this.status.lastHealthState = 'degraded';
        this.status.lastHealthFailureReason = errors[0];
        logger.warn('ConnectionMonitorService', 'Health check found errors', {
          errorCount: errors.length,
          errors: errors.slice(0, 3),
        });
      } else {
        this.status.lastHealthState = 'healthy';
        this.status.lastHealthFailureReason = null;
        logger.debug('ConnectionMonitorService', 'Health check passed');
      }
    } catch (error) {
      if (isStale()) {
        return;
      }
      const failureReason =
        error instanceof Error ? error.message : String(error);
      this.status.lastHealthState = 'failed';
      this.status.lastHealthFailureReason = failureReason;
      logger.error('ConnectionMonitorService', 'Health check failed', error);
      this.tunnelProbeFailStreak += 1;
      if (
        this.tunnelProbeFailStreak ===
        ConnectionMonitorService.TUNNEL_PROBE_STREAK_BEFORE_NOTIFY
      ) {
        this.recordError(failureReason, this.status.currentServer);
      }
    }
  }

  private async runProbe(
    signal: AbortSignal,
    tunnelAttempts: number,
    stage: 'periodic' | 'recheck' = 'periodic',
  ): Promise<ConnectionHealthProbeResult> {
    const started = Date.now();
    const mode = configService.getConnectionMode();
    const guard = desktopKillSwitch?.status;
    const result = await runConnectionHealthProbe({
      getXrayHealthStatus: () => xrayService.getHealthStatus(),
      connectionMode: mode,
      directBlocked: !!guard,
      ports: xrayService.getActivePorts(),
      tunnelProbe: {
        stage,
        timeoutMs: CONNECTION_MONITOR_TIMING.healthTunnelProbeTimeoutMs,
        attempts: tunnelAttempts,
        gapMs: CONNECTION_MONITOR_TIMING.healthTunnelProbeGapMs,
      },
      signal,
    });
    if (!signal.aborted) {
      const details = {
        stage,
        mode,
        killSwitch: guard ?? 'off',
        outcome: result.type,
        localProxyReachable: result.localProxyReachable,
        durationMs: Date.now() - started,
        uplinkCheck:
          result.type === 'host-offline' || result.type === 'tunnel-failed'
            ? guard
              ? 'local-route-or-interface'
              : 'host-connectivity'
            : undefined,
      };
      if (result.type !== 'healthy')
        logger.warn('ConnectionMonitorService', 'Health probe result', details);
      else if (stage === 'recheck' || this.tunnelProbeFailStreak > 0)
        logger.info(
          'ConnectionMonitorService',
          'Health probe recovered',
          details,
        );
      else
        logger.debug(
          'ConnectionMonitorService',
          'Health probe result',
          details,
        );
    }
    return result;
  }

  private async readNewLogLines(count: number): Promise<string[]> {
    return this.xrayLogCursor.readNewLines(count);
  }

  private resetLogCursorToFileEnd(): void {
    this.xrayLogCursor.resetToFileEnd();
  }

  private analyzeLogForErrors(logLines: string[]): string[] {
    return extractBlockingErrors(logLines);
  }

  public getStatus(): ConnectionStatus {
    return { ...this.status };
  }
}

export const connectionMonitorService = new ConnectionMonitorService();
