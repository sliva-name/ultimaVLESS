import { EventEmitter } from 'events';
import { APP_CONSTANTS, PRIMARY_RUNTIME_PORTS } from '@/shared/constants';
import type { SessionPhase } from '@/shared/ipc';
import { type ConnectionMode, VlessConfig } from '@/shared/types';
import { configService, ConfigService } from '@/main/services/ConfigService';
import {
  connectionMonitorService,
  ConnectionMonitorService,
  type HealthFailureEvent,
} from '@/main/services/ConnectionMonitorService';
import {
  hasTunPrivileges,
  requestTunPrivilegesRelaunch,
} from '@/main/services/PrivilegeService';
import {
  systemProxyService,
  SystemProxyService,
} from '@/main/services/SystemProxyService';
import {
  tunRouteService,
  TunRouteService,
} from '@/main/services/TunRouteService';
import { xrayService, XrayService } from '@/main/services/XrayService';
import { logger } from '@/main/services/LoggerService';
import { CONNECTION_MONITOR_TIMING } from '@/main/services/connectionMonitor/timing';
import { isHostInternetUnavailable } from '@/main/services/connectionMonitor/healthProbe';
import { appLifecycle } from '@/main/runtime/appLifecycle';
import {
  startupRecovery,
  type NetworkRecoveryGate,
} from '@/main/runtime/startupRecovery';
import type { ConnectionSpec } from './ConnectionSpec';
import {
  createConnectionRuntime,
  type ConnectionRuntime,
} from './ConnectionRuntime';
import {
  createProxyNetworkRuntime,
  createTunNetworkRuntime,
} from './NetworkModeRuntime';
import { createRuntimeValidator } from './RuntimeValidator';
import {
  ConnectionOperationAbortedError,
  isConnectionOperationCancelled,
  throwIfAborted,
  waitForRetry,
} from './abort';
import {
  createAutoSwitchPolicy,
  type ConnectionPolicy,
  type PolicyDecision,
} from './ConnectionPolicy';
import { SessionPolicyState } from './SessionPolicyState';
import { desktopKillSwitch } from '@/main/services/killSwitch';
import { macVpn } from '@/main/services/macVpn';
import type { DesktopKillSwitch } from '@/main/services/DesktopKillSwitch';
import { resolveChainVia } from '@/main/services/serverChain';
import type { ServerRepository } from '@/main/domain/server/ServerRepository';
import { getServerRepository } from '@/main/infrastructure/persistence/ElectronServerRepository';
import { isSameServerIdentity } from '@/shared/serverIdentity';
import {
  activeServerIdFromState,
  connectionStateToSessionPhase,
  isConnectionStateInFlight,
  lastErrorFromState,
  type ConnectionState,
} from './ConnectionState';

interface RecoveryPlan {
  event: HealthFailureEvent;
  action: Exclude<PolicyDecision, { action: 'none' }>;
  mode: ConnectionMode;
  protectedTun: boolean;
  stopped: boolean;
}

interface ConnectionManagerDeps {
  app: {
    /**
     * Quit this process because an elevated replacement has been started.
     * Lock hand-over, window hiding and log ownership are app-lifecycle
     * concerns handled by the listener, not by the session owner.
     */
    quitForElevatedRelaunch: () => void;
  };
  constants: { ports: typeof PRIMARY_RUNTIME_PORTS };
  configService: ConfigService;
  connectionMonitorService: ConnectionMonitorService;
  hasTunPrivileges: typeof hasTunPrivileges;
  requestTunPrivilegesRelaunch: typeof requestTunPrivilegesRelaunch;
  proxyService: SystemProxyService;
  routeService: TunRouteService;
  coreService: XrayService;
  /**
   * Startup recovery may still be undoing routes/proxy state of a crashed
   * session; the stack must not be mutated underneath it.
   */
  recoveryGate?: NetworkRecoveryGate;
  runtime?: ConnectionRuntime;
  serverRepository?: ServerRepository;
  policy?: ConnectionPolicy;
  isHostOffline?: (mode: ConnectionMode) => boolean | Promise<boolean>;
  guard?: Pick<
    DesktopKillSwitch,
    'status' | 'lock' | 'unlock' | 'authorize' | 'resolve' | 'recover'
  >;
}

export class ConnectionManagerRelaunchError extends Error {
  public readonly relaunched = true;

  constructor(message = 'Restarting as administrator') {
    super(message);
    this.name = 'ConnectionManagerRelaunchError';
  }
}

const ALLOWED_TRANSITIONS: Record<SessionPhase, readonly SessionPhase[]> = {
  idle: ['connecting', 'disconnecting', 'failed'],
  connecting: ['connected', 'failed', 'disconnecting', 'switching'],
  connected: ['disconnecting', 'switching', 'connecting', 'failed'],
  switching: ['connected', 'failed', 'disconnecting', 'connecting'],
  disconnecting: ['idle', 'failed', 'connecting', 'switching'],
  failed: ['idle', 'connecting', 'disconnecting', 'switching'],
};

type InFlightState = Extract<
  ConnectionState,
  { type: 'starting' | 'stopping' | 'switching' }
>;

/**
 * Session owner. The data plane (`ConnectionRuntime`) is transactional:
 * start/switch either finish up or tear themselves down.
 *
 * The queue has one running task. A new public call aborts the current task
 * and then enqueues the replacement. The aborted task must not touch the
 * stack — the replacement is the owner. There is no follow-up cleanup
 * enqueue after connect/switch.
 */
export class ConnectionManager extends EventEmitter {
  private operationQueue: Promise<void> = Promise.resolve();
  private state: ConnectionState = { type: 'disconnected' };
  private generation = 0;
  private operationAbort: AbortController | null = null;
  private autoSwitchTimer: NodeJS.Timeout | null = null;
  private healthPolicyArmed = false;
  private readonly policyState = new SessionPolicyState();
  private readonly runtime: ConnectionRuntime;
  private readonly servers: ServerRepository;
  private readonly policy: ConnectionPolicy;

  constructor(
    private readonly deps: ConnectionManagerDeps = {
      app: {
        quitForElevatedRelaunch: () =>
          appLifecycle.requestQuit('elevated-relaunch'),
      },
      constants: {
        ports: {
          http: APP_CONSTANTS.PORTS.HTTP,
          socks: APP_CONSTANTS.PORTS.SOCKS,
          api: APP_CONSTANTS.PORTS.API,
        },
      },
      configService,
      connectionMonitorService,
      hasTunPrivileges,
      requestTunPrivilegesRelaunch,
      proxyService: systemProxyService,
      routeService: tunRouteService,
      coreService: xrayService,
      recoveryGate: startupRecovery,
      guard: desktopKillSwitch,
    },
  ) {
    super();
    this.servers = deps.serverRepository ?? {
      get: (id) => getServerRepository().get(id),
      list: () => getServerRepository().list(),
      saveAll: (servers) => getServerRepository().saveAll(servers),
    };
    this.policy = deps.policy ?? createAutoSwitchPolicy();
    // The toggle outlives the process (restarts, elevated TUN relaunch);
    // the blocked ledger deliberately does not.
    this.policyState.setAutoSwitchingEnabled(
      deps.configService.getAutoSwitchingEnabled(),
    );
    this.runtime =
      deps.runtime ??
      createConnectionRuntime({
        xray: deps.coreService,
        proxy: createProxyNetworkRuntime(deps.proxyService),
        tun: createTunNetworkRuntime(
          deps.routeService,
          deps.configService,
          process.platform,
          deps.guard,
          resolveChainVia,
        ),
        guard: deps.guard,
        validator: createRuntimeValidator({
          getXrayHealthStatus: () => deps.coreService.getHealthStatus(),
        }),
      });
  }

  public getConnectionState(): ConnectionState {
    return this.state;
  }

  public getPhase(): SessionPhase {
    return connectionStateToSessionPhase(this.state);
  }

  public getKillSwitchStatus() {
    return this.deps.guard?.status;
  }

  public async recoverKillSwitch(): Promise<void> {
    if (!this.deps.guard?.status) return;
    await this.deps.guard.recover();
    this.emit('policy-changed');
  }

  public getLastError(): string | null {
    return lastErrorFromState(this.state);
  }

  public isBusy(): boolean {
    return isConnectionStateInFlight(this.state);
  }

  public getBlockedServerIds(): string[] {
    return this.policyState.getBlockedServerIds();
  }

  public getAutoSwitchingEnabled(): boolean {
    return this.policyState.getAutoSwitchingEnabled();
  }

  public setAutoSwitchingEnabled(enabled: boolean): void {
    this.policyState.setAutoSwitchingEnabled(enabled);
    this.deps.configService.setAutoSwitchingEnabled(enabled);
    this.emit('policy-changed');
  }

  public clearBlockedServers(): void {
    this.policyState.clearBlocked();
    this.emit('policy-changed');
  }

  /**
   * Catalog refresh can rotate the stored uuid while the connection
   * fingerprint stays the same. Session owns the live id — remap it here,
   * do not infer from monitor or a shared CDN host:port.
   */
  public reconcileActiveServer(
    nextServers: VlessConfig[],
    previousServers: VlessConfig[],
  ): string | null {
    const liveId = activeServerIdFromState(this.state);
    if (!liveId) {
      return null;
    }
    const exact = nextServers.find((server) => server.uuid === liveId);
    if (exact) {
      this.deps.connectionMonitorService.setProbeTarget(exact);
      return liveId;
    }
    const previous = previousServers.find((server) => server.uuid === liveId);
    if (!previous) {
      return liveId;
    }
    const remapped = nextServers.find((server) =>
      isSameServerIdentity(server, previous),
    );
    if (!remapped) {
      return liveId;
    }
    this.replaceActiveServerId(liveId, remapped.uuid);
    this.deps.connectionMonitorService.setProbeTarget(remapped);
    return remapped.uuid;
  }

  private nextGeneration(): number {
    this.generation += 1;
    return this.generation;
  }

  private abortCurrentOperation(): void {
    // Invalidate a pending recheck immediately, before the next queued
    // operation gets a chance to update the visible phase.
    this.nextGeneration();
    if (this.autoSwitchTimer) {
      clearTimeout(this.autoSwitchTimer);
      this.autoSwitchTimer = null;
    }
    this.healthPolicyArmed = false;
    this.operationAbort?.abort();
  }

  private buildSpec(server: VlessConfig): ConnectionSpec {
    const mode = this.deps.configService.getConnectionMode();
    const protectTun =
      mode === 'tun' &&
      this.deps.guard &&
      this.deps.configService.getPerformanceSettings().tunKillSwitch;
    return {
      server,
      mode,
      ...(protectTun ? { protectTun: true } : {}),
      ports: this.deps.constants.ports,
    };
  }

  private replaceActiveServerId(fromId: string, toId: string): void {
    if (fromId === toId) {
      return;
    }
    if (this.state.type === 'connected' || this.state.type === 'starting') {
      this.transitionTo({ ...this.state, serverId: toId });
      return;
    }
    if (this.state.type === 'switching') {
      this.transitionTo({
        ...this.state,
        from: this.state.from === fromId ? toId : this.state.from,
        to: this.state.to === fromId ? toId : this.state.to,
      });
    }
  }

  private async hostIsOffline(): Promise<boolean> {
    const mode = this.deps.configService.getConnectionMode();
    if (this.deps.isHostOffline) {
      return this.deps.isHostOffline(mode);
    }
    return isHostInternetUnavailable(
      mode,
      process.platform,
      !!this.getKillSwitchStatus(),
    );
  }

  private retargetSwitch(toId: string): void {
    if (this.state.type !== 'switching' || this.state.to === toId) {
      return;
    }
    this.transitionTo({ ...this.state, to: toId });
  }

  private transitionTo(next: ConnectionState): void {
    const fromPhase = connectionStateToSessionPhase(this.state);
    const toPhase = connectionStateToSessionPhase(next);
    if (fromPhase !== toPhase) {
      const allowed = ALLOWED_TRANSITIONS[fromPhase];
      if (!allowed.includes(toPhase)) {
        throw new Error(`Illegal session transition ${fromPhase} → ${toPhase}`);
      }
    }
    this.state = next;
    if (fromPhase !== toPhase) {
      this.emit('phase-changed', toPhase);
    }
    this.emit('state-changed', next);
  }

  private enqueue<T>(
    createInFlight: () => InFlightState,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const run = this.operationQueue.then(async () => {
      const abort = new AbortController();
      this.operationAbort = abort;
      const inFlight = createInFlight();
      this.transitionTo(inFlight);
      if (inFlight.type === 'switching') {
        this.deps.connectionMonitorService.pauseProbes();
      }
      try {
        const result = await task(abort.signal);
        throwIfAborted(abort.signal);
        if (inFlight.type === 'stopping') {
          this.healthPolicyArmed = false;
          this.transitionTo(
            inFlight.outcome === 'failed'
              ? {
                  type: 'failed',
                  reason: inFlight.reason ?? {
                    message: 'Connection failed',
                  },
                }
              : { type: 'disconnected' },
          );
        } else {
          const serverId =
            activeServerIdFromState(this.state) ??
            (inFlight.type === 'starting' ? inFlight.serverId : inFlight.to);
          const mode =
            this.state.type === 'switching' || this.state.type === 'starting'
              ? this.state.mode
              : inFlight.mode;
          this.transitionTo({ type: 'connected', serverId, mode });
          this.healthPolicyArmed = false;
        }
        return result;
      } catch (error) {
        if (
          error instanceof ConnectionManagerRelaunchError ||
          isConnectionOperationCancelled(error) ||
          abort.signal.aborted
        ) {
          throw error;
        }
        this.healthPolicyArmed = false;
        this.deps.connectionMonitorService.stopMonitoring({
          message: error instanceof Error ? error.message : String(error),
          preserveLastError: true,
        });
        this.transitionTo({
          type: 'failed',
          reason: {
            message: error instanceof Error ? error.message : String(error),
          },
        });
        throw error;
      }
    });
    this.operationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private getServer(serverId: string): VlessConfig {
    const server = this.servers.get(serverId);
    if (!server) {
      throw new Error('Selected server was not found in local configuration');
    }
    return server;
  }

  private commitServer(server: VlessConfig, signal: AbortSignal): void {
    throwIfAborted(signal);
    // A refresh may have remapped the live ID while the core was starting.
    // Keep selection, monitoring and the connected state on the same row.
    const id = activeServerIdFromState(this.state) ?? server.uuid;
    const current = id === server.uuid ? server : this.getServer(id);
    this.deps.configService.setSelectedServerId(current.uuid);
    this.deps.connectionMonitorService.startMonitoring(current);
  }

  private async ensureTunReady(server: VlessConfig): Promise<void> {
    if (!this.deps.routeService.isSupported()) {
      throw new Error(
        this.deps.routeService.getUnsupportedReason() ||
          'TUN mode is not supported on this operating system.',
      );
    }

    if (await this.deps.hasTunPrivileges()) {
      return;
    }

    if (process.platform === 'win32') {
      this.deps.configService.setSelectedServerId(server.uuid);
      this.deps.configService.setPendingTunReconnect(server.uuid);
      const relaunched = await this.deps.requestTunPrivilegesRelaunch();
      if (relaunched) {
        this.deps.app.quitForElevatedRelaunch();
        throw new ConnectionManagerRelaunchError();
      }
      this.deps.configService.clearPendingTunReconnect();
      throw new Error(
        'TUN mode requires Administrator rights. Please approve UAC prompt or run UltimaVLESS as Administrator.',
      );
    }

    // Linux elevates only the Xray process via pkexec (see XrayService), so
    // reaching here means neither root nor PolicyKit is available.
    if (process.platform === 'linux') {
      throw new Error(
        'TUN mode needs elevated privileges. Install a PolicyKit agent (pkexec) so UltimaVLESS can request them at connect time, or run UltimaVLESS as root.',
      );
    }

    throw new Error(
      'TUN mode requires root privileges on this operating system. Please run the app with elevated permissions.',
    );
  }

  /**
   * Startup recovery (undoing a crashed session's system proxy / routes) runs
   * in the background after the first window; wait for it before touching the
   * stack so it cannot switch off a system proxy this connect has just set.
   */
  private async awaitNetworkRecovery(signal: AbortSignal): Promise<void> {
    await this.deps.recoveryGate?.awaitNetworkRecovery();
    throwIfAborted(signal);
  }

  private async connectUnsafe(
    serverId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const server = this.getServer(serverId);
    const spec = this.buildSpec(server);

    if (spec.mode === 'tun') {
      await this.ensureTunReady(server);
    }

    throwIfAborted(signal);
    await this.awaitNetworkRecovery(signal);
    await this.runtime.start(spec, signal);
    this.deps.configService.clearPendingTunReconnect();
    this.commitServer(server, signal);
  }

  public connect(serverId: string): Promise<void> {
    if (
      this.state.type === 'connected' &&
      this.state.serverId === serverId &&
      this.runtime.status().xrayRunning
    ) {
      return Promise.resolve();
    }
    this.abortCurrentOperation();
    return this.enqueue(
      () => ({
        type: 'starting',
        serverId,
        mode: this.deps.configService.getConnectionMode(),
        generation: this.nextGeneration(),
      }),
      (signal) => this.connectUnsafe(serverId, signal),
    );
  }

  /**
   * Brings a connected session up again with the current settings, e.g. in
   * the connection mode just picked. Goes through the normal connect path, so
   * TUN still asks for its privileges. No-op unless connected.
   */
  public reconnect(): Promise<void> {
    if (this.state.type !== 'connected') {
      return Promise.resolve();
    }
    const serverId = this.state.serverId;
    this.abortCurrentOperation();
    return this.enqueue(
      () => ({
        type: 'starting',
        serverId,
        mode: this.deps.configService.getConnectionMode(),
        generation: this.nextGeneration(),
      }),
      (signal) => this.connectUnsafe(serverId, signal),
    );
  }

  public disconnect(
    options: {
      preservePendingTunReconnect?: boolean;
      preserveKillSwitch?: boolean;
    } = {},
  ): Promise<void> {
    // A background recheck still shows Disconnect. Only a visible connect
    // or switch is a Cancel, unless shutdown supplies an explicit policy.
    const cancelling =
      this.state.type === 'switching' || this.state.type === 'starting';
    const preserveKillSwitch = options.preserveKillSwitch ?? cancelling;
    this.abortCurrentOperation();
    return this.enqueue(
      () => ({
        type: 'stopping',
        generation: this.nextGeneration(),
        outcome: 'idle',
      }),
      async () => {
        this.healthPolicyArmed = false;
        if (!options.preservePendingTunReconnect) {
          this.deps.configService.clearPendingTunReconnect();
        }
        this.deps.connectionMonitorService.stopMonitoring({
          message: 'Disconnected',
        });
        await this.runtime.stop();
        if (!preserveKillSwitch && this.deps.guard?.status) {
          await this.deps.guard.unlock();
        }
      },
    );
  }

  public switchToServer(server: VlessConfig): Promise<void> {
    this.abortCurrentOperation();
    return this.enqueue(
      () => ({
        type: 'switching',
        from: activeServerIdFromState(this.state) ?? '',
        to: server.uuid,
        mode: this.deps.configService.getConnectionMode(),
        generation: this.nextGeneration(),
      }),
      async (signal) => {
        await this.runtime.switch(this.buildSpec(server), signal);
        this.commitServer(server, signal);
      },
    );
  }

  /**
   * UAC relaunch persist is a settings-store port. Session consumes it and
   * either adopts the already-live id or starts TUN again.
   */
  public async resumePendingTunAfterRelaunch(): Promise<boolean> {
    const pendingId = this.deps.configService.consumePendingTunReconnect();
    if (!pendingId) {
      return false;
    }
    if (this.state.type === 'connected') {
      const liveId = activeServerIdFromState(this.state);
      const selectedId = this.deps.configService.getSelectedServerId();
      if (liveId === pendingId || liveId === selectedId) {
        return true;
      }
    }
    return this.resumePendingTun(
      this.deps.configService.getSelectedServerId() ?? pendingId,
    );
  }

  private resumePendingTun(serverId: string): Promise<boolean> {
    if (this.deps.configService.getConnectionMode() !== 'tun') {
      return Promise.resolve(false);
    }
    this.abortCurrentOperation();
    return this.enqueue(
      () => ({
        type: 'starting',
        serverId,
        mode: 'tun' as const,
        generation: this.nextGeneration(),
      }),
      async (signal) => {
        const server = this.getServer(serverId);
        await this.ensureTunReady(server);
        await this.awaitNetworkRecovery(signal);
        await this.runtime.start(this.buildSpec(server), signal);
        this.commitServer(server, signal);
        return true;
      },
    );
  }

  public cleanupAfterFailure(reason?: string): Promise<void> {
    const message = reason ?? 'Connection cleanup';
    return this.enqueue(
      () => ({
        type: 'stopping',
        generation: this.nextGeneration(),
        outcome: 'failed',
        reason: { message },
      }),
      async () => {
        this.deps.connectionMonitorService.stopMonitoring({
          message,
          preserveLastError: true,
        });
        await this.runtime.stop();
      },
    );
  }

  private decideRecovery(
    event: HealthFailureEvent,
    server: VlessConfig = event.server,
  ): PolicyDecision {
    return this.policy.onHealthFailure({
      server,
      reason: event.reason,
      blocking: event.blocking,
      autoSwitchEnabled: this.getAutoSwitchingEnabled(),
      servers: this.servers.list(),
      blockedServerIds: new Set(this.policyState.getBlockedServerIds()),
    });
  }

  public async handleHealthFailure(event: HealthFailureEvent): Promise<void> {
    if (
      this.state.type !== 'connected' ||
      this.healthPolicyArmed ||
      this.state.serverId !== event.server.uuid
    )
      return;
    this.healthPolicyArmed = true;
    const mode = this.state.mode;
    const protectedTun = !!this.getKillSwitchStatus();
    const decision = this.decideRecovery(event);
    if (decision.action === 'none') {
      this.healthPolicyArmed = false;
      return;
    }
    if (
      event.blocking &&
      !event.tunnelProbe &&
      decision.action !== 'reconnect'
    ) {
      this.policyState.markBlocked(event.server.uuid);
      this.emit('policy-changed');
    }
    // A dead process has no transport to recheck. Clean up its remaining
    // routes and permits before scheduling a new start under the same guard.
    const stopped = decision.action === 'reconnect' && !!event.runtimeStopped;
    if (stopped || (decision.action === 'disconnect' && !event.tunnelProbe)) {
      const expected = this.generation + 1;
      try {
        await this.cleanupAfterFailure(event.reason);
      } catch (error) {
        logger.error(
          'ConnectionManager',
          'Cleanup after health failure failed',
          error,
        );
        return;
      }
      if (this.generation !== expected) return;
      this.healthPolicyArmed = stopped;
      if (!stopped) return;
    }
    this.scheduleRecovery({
      event,
      action: decision,
      mode,
      protectedTun,
      stopped,
    });
  }

  public async handleRuntimeFailure(
    reason: string,
    options: { localProxyReachable?: boolean | null } = {},
  ): Promise<void> {
    this.deps.connectionMonitorService.noteFailure(reason, options);
    if (this.state.type !== 'connected') {
      return;
    }
    const server = this.servers.get(this.state.serverId);
    if (!server) {
      logger.warn(
        'ConnectionManager',
        'Runtime failure without a catalog server',
        { reason },
      );
      return;
    }
    await this.handleHealthFailure({
      server,
      reason,
      blocking: true,
      runtimeStopped: !this.deps.coreService.isRunning(),
    });
  }

  private scheduleRecovery(plan: RecoveryPlan): void {
    const { action, stopped, mode, protectedTun } = plan;
    const generation = this.generation;
    logger.info('ConnectionManager', 'Scheduling connection recovery', {
      action: action.action,
      stopped,
      mode,
      protectedTun,
      delayMs: CONNECTION_MONITOR_TIMING.autoSwitchDelayMs,
      candidates: action.action === 'switch' ? action.candidates.length : 0,
    });
    this.autoSwitchTimer = setTimeout(() => {
      this.autoSwitchTimer = null;
      void this.confirmRecovery(plan, generation)
        .catch((error) => {
          if (!isConnectionOperationCancelled(error))
            logger.error(
              'ConnectionManager',
              'Connection recovery failed',
              error,
            );
        })
        .finally(() => {
          if (generation === this.generation) this.healthPolicyArmed = false;
        });
    }, CONNECTION_MONITOR_TIMING.autoSwitchDelayMs);
  }

  private async confirmRecovery(
    plan: RecoveryPlan,
    generation: number,
  ): Promise<void> {
    const { event, mode, protectedTun, stopped } = plan;
    let action: PolicyDecision = plan.action;
    let current = event.server;
    if (generation !== this.generation) return;
    if (stopped) {
      if (this.state.type !== 'failed') return;
    } else {
      if (this.state.type !== 'connected') return;
      const recheck =
        await this.deps.connectionMonitorService.recheckBeforeSwitch();
      if (this.state.type !== 'connected' || this.generation !== generation)
        return;
      if (recheck !== 'still-failing') {
        this.policyState.unblock(event.server.uuid);
        this.emit('policy-changed');
        logger.info('ConnectionManager', 'Recovery called off', {
          reason: recheck,
        });
        return;
      }
      // The subscription can change while the confirmation probe is running.
      // Rank the current catalog, including the single-server retry policy.
      if (action.action === 'switch') {
        const live = this.servers.get(this.state.serverId);
        if (!live) {
          await this.cleanupAfterFailure(event.reason);
          return;
        }
        current = live;
        action = this.decideRecovery(event, current);
        if (action.action === 'none') return;
      }
    }
    if (action.action === 'reconnect' && this.getAutoSwitchingEnabled()) {
      // Read the live id again after a catalog refresh. Never fall back to
      // an unrelated profile or to a less restrictive network mode.
      const id =
        this.state.type === 'connected'
          ? this.state.serverId
          : event.server.uuid;
      await this.reconnectSingle(id, mode, protectedTun);
      return;
    }
    if (event.tunnelProbe) {
      this.policyState.markBlocked(current.uuid);
      this.emit('policy-changed');
    }
    if (action.action === 'switch' && this.getAutoSwitchingEnabled()) {
      await this.runAutoSwitch(action.candidates, current);
    } else if (!stopped) {
      await this.cleanupAfterFailure(event.reason);
    }
  }

  private reconnectSingle(
    serverId: string,
    mode: ConnectionMode,
    protectedTun: boolean,
  ): Promise<void> {
    const monitor = this.deps.connectionMonitorService;
    return this.enqueue(
      () => ({
        type: 'switching',
        from: serverId,
        to: serverId,
        mode,
        generation: this.nextGeneration(),
      }),
      async (signal) => {
        const { reconnectDelaysMs, reconnectOfflinePollMs } =
          CONNECTION_MONITOR_TIMING;
        try {
          for (const [index, delayMs] of reconnectDelaysMs.entries()) {
            const attempt = index + 1;
            logger.info(
              'ConnectionManager',
              'Single server reconnect scheduled',
              { attempt, delayMs, mode, protectedTun },
            );
            if (delayMs) await waitForRetry(delayMs, signal);
            throwIfAborted(signal);
            let waiting = false;
            for (;;) {
              throwIfAborted(signal);
              if (!this.getAutoSwitchingEnabled())
                throw new Error('Automatic recovery disabled');
              if (
                this.deps.configService.getConnectionMode() !== mode ||
                (protectedTun && !this.getKillSwitchStatus())
              )
                throw new Error('VPN policy changed during automatic recovery');
              if (!(await this.hostIsOffline())) break;
              if (!waiting)
                logger.info(
                  'ConnectionManager',
                  'Waiting for uplink before reconnect',
                  { attempt },
                );
              waiting = true;
              await waitForRetry(reconnectOfflinePollMs, signal);
            }
            throwIfAborted(signal);
            const id =
              this.state.type === 'switching' ? this.state.to : serverId;
            const candidate = this.getServer(id);
            const spec = this.buildSpec(candidate);
            if (spec.mode !== mode || (protectedTun && !spec.protectTun))
              throw new Error('VPN policy changed during automatic recovery');
            monitor.notifySwitching(candidate, candidate.name);
            const start = Date.now();
            try {
              // switch() re-locks before teardown and validates through the
              // replacement core before returning. Never call disconnect().
              await this.runtime.switch(spec, signal);
            } catch (error) {
              throwIfAborted(signal);
              if (isConnectionOperationCancelled(error)) throw error;
              logger.warn(
                'ConnectionManager',
                'Single server reconnect failed',
                {
                  attempt,
                  durationMs: Date.now() - start,
                  killSwitch: this.getKillSwitchStatus() ?? 'off',
                  reason:
                    error instanceof Error ? error.message : 'Unknown error',
                },
              );
              if (
                this.getKillSwitchStatus() === 'recovery' ||
                index + 1 === reconnectDelaysMs.length
              )
                throw error;
              continue;
            }
            throwIfAborted(signal);
            this.policyState.unblock(serverId);
            this.policyState.unblock(candidate.uuid);
            this.commitServer(candidate, signal);
            this.emit('policy-changed');
            logger.info('ConnectionManager', 'Single server reconnected', {
              attempt,
              durationMs: Date.now() - start,
            });
            return;
          }
        } catch (error) {
          throwIfAborted(signal);
          if (!isConnectionOperationCancelled(error)) await this.runtime.stop();
          throw error;
        }
      },
    );
  }

  private async runAutoSwitch(
    candidates: VlessConfig[],
    from: VlessConfig,
  ): Promise<void> {
    const monitor = this.deps.connectionMonitorService;
    try {
      await this.enqueue(
        () => ({
          type: 'switching',
          from: from.uuid,
          to: candidates[0]?.uuid ?? from.uuid,
          mode: this.deps.configService.getConnectionMode(),
          generation: this.nextGeneration(),
        }),
        async (signal) => {
          const startedAt = Date.now();
          const budgetMs = CONNECTION_MONITOR_TIMING.autoSwitchBudgetMs;
          let budgetExhausted = false;
          let hostOffline = false;
          for (const planned of candidates) {
            throwIfAborted(signal);
            // Earlier attempts can span another catalog refresh.
            const candidate = this.servers.get(planned.uuid);
            if (!candidate || !isSameServerIdentity(candidate, planned))
              continue;
            if (Date.now() - startedAt >= budgetMs) {
              budgetExhausted = true;
              break;
            }
            this.retargetSwitch(candidate.uuid);
            monitor.notifySwitching(candidate, from.name);
            try {
              await this.runtime.switch(this.buildSpec(candidate), signal);
              this.commitServer(candidate, signal);
              logger.info('ConnectionManager', 'Auto-switch succeeded', {
                from: from.name,
                to: candidate.name,
              });
              return;
            } catch (error) {
              if (error instanceof ConnectionOperationAbortedError) {
                throw error;
              }
              const reason =
                error instanceof Error ? error.message : String(error);
              if (await this.hostIsOffline()) {
                hostOffline = true;
                logger.warn(
                  'ConnectionManager',
                  'Auto-switch aborted: host internet unavailable',
                  { server: candidate.name, reason },
                );
                break;
              }
              this.policyState.markBlocked(candidate.uuid);
              this.emit('policy-changed');
              logger.warn('ConnectionManager', 'Auto-switch candidate failed', {
                server: candidate.name,
                reason,
              });
            }
          }
          monitor.stopMonitoring({
            message: 'Auto-switch failed',
            preserveLastError: true,
          });
          await this.runtime.stop();
          throw new Error(
            hostOffline
              ? 'Auto-switch aborted: host internet unavailable'
              : budgetExhausted
                ? 'Auto-switch stopped: time budget exhausted'
                : 'Auto-switch failed: no working servers found',
          );
        },
      );
    } catch (error) {
      if (isConnectionOperationCancelled(error)) {
        return;
      }
      logger.error('ConnectionManager', 'Auto-switch failed', error);
    }
  }
}

export const connectionManager = new ConnectionManager();
macVpn?.configure(
  () => configService.getPerformanceSettings().tunMtu,
  () => {
    connectionManager.emit('policy-changed');
    // A provider stopped in System Settings is a local failure. Don't mark
    // a healthy server blocked or try to bypass the user's OS decision.
    if (connectionManager.getPhase() === 'connected') {
      connectionMonitorService.pauseProbes();
      void connectionManager
        .cleanupAfterFailure('macOS VPN session lost')
        .catch((error) =>
          logger.error('ConnectionManager', 'macOS VPN cleanup failed', error),
        );
    }
  },
);
