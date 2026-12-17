import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import fsPromises from 'fs/promises';
import { EventEmitter } from 'events';
import { app } from 'electron';
import { ConnectionMode, VlessConfig } from '@/shared/types';
import { XrayHealthStatus } from '@/shared/ipc';
import {
  APP_CONSTANTS,
  PRIMARY_RUNTIME_PORTS,
  type RuntimePorts,
} from '@/shared/constants';
import {
  XrayConfigCompiler,
  type XrayRuntimeContext,
} from './XrayConfigCompiler';
import { configService } from './ConfigService';
import { logger } from './LoggerService';
import { probeTcpPort } from './networkProbe';
import { getBinResourcesPath } from '@/main/utils/runtimePaths';
import { resolveSystemBinary } from './platform/systemBinaries';
import {
  buildElevatedXrayCommand,
  describeElevatedWrapperExit,
  findPkexecPath,
  isProcessRoot,
  shouldElevateXray,
} from './PrivilegeService';
import { prepareElevatedCore, type ElevatedCore } from './xray/elevatedCore';
import { waitForProcessExit as awaitChildExit } from './xray/waitForProcessExit';
import { trackOwnedXrayProcess } from './xray/ownedProcesses';
import {
  sendConsoleBreak,
  stopWindowsTunSync,
} from './xray/windowsConsoleBreak';
import { findBusyLoopbackPort } from './xray/loopbackPorts';
import { summarizeStartupFailure } from './xray/startupFailure';
import { resolveChainVia } from './serverChain';
import { macVpn } from './macVpn';

export interface XrayUnexpectedExitEvent {
  config: VlessConfig;
  code: number | null;
  signal: NodeJS.Signals | null;
  reason: string;
}

export interface XrayStartOptions {
  /** The exact first hop authorized by the firewall. Null means no chain. */
  guardedVia?: VlessConfig | null;
  guardedExceptions?: XrayRuntimeContext['guardedExceptions'];
  /** TUN: adapter alias Xray binds its sockets to (`autoOutboundsInterface`). */
  outboundInterface?: string;
  /** Windows TUN: WFP filters against DNS leaks. */
  blockDnsLeaks?: boolean;
  /** TUN: false when the TUN interface cannot take an IPv6 address. */
  tunIpv6?: boolean;
  /** TUN on Linux: `/1` halves instead of the default route. */
  tunSplitDefaultRoute?: boolean;
  ports?: RuntimePorts;
  /** `staging` starts a second process without stopping the active one. */
  slot?: 'active' | 'staging';
  /**
   * Gives up waiting for readiness and stops the new process, e.g. on
   * disconnect while the PolicyKit prompt of a Linux TUN start is still open.
   */
  signal?: AbortSignal;
}

function withCause(message: string, cause: string | null): string {
  return cause ? `${message}: ${cause}` : message;
}

/**
 * Service responsible for managing the Xray-core process.
 * Handles configuration generation, process spawning, and lifecycle management.
 */
export class XrayService extends EventEmitter {
  private process: ChildProcess | null = null;
  private stagingProcess: ChildProcess | null = null;
  private stagingPorts: RuntimePorts | null = null;
  private activePorts: RuntimePorts = { ...PRIMARY_RUNTIME_PORTS };
  private resourcesPath: string;
  /** Max wait for SOCKS/HTTP listeners (also covers early-crash detection). */
  private static readonly READINESS_TIMEOUT_MS = 3000;
  /**
   * Windows TUN: Xray creates the Wintun adapter synchronously while its
   * inbound manager starts the inbounds in Go map (random) order, so SOCKS/HTTP
   * may only start listening once the adapter exists. That takes seconds on
   * machines with many stale Wintun devices (issue #58). An early Xray exit is
   * still reported at once.
   */
  private static readonly WINDOWS_TUN_READINESS_TIMEOUT_MS = 20_000;
  private static readonly READINESS_RETRY_MS = 50;
  /** Short connect timeout so failed polls do not burn the readiness budget. */
  private static readonly READINESS_PROBE_TIMEOUT_MS = 200;
  private static readonly STOP_TIMEOUT_MS = 3000;
  /**
   * Windows TUN stop: the Ctrl+Break helper (PowerShell + Add-Type) plus Xray
   * closing the Wintun adapter, before the forced kill.
   */
  private static readonly WINDOWS_TUN_STOP_TIMEOUT_MS = 5_000;
  private static readonly KILL_GRACE_MS = 1_000;
  /**
   * Elevated (pkexec) spawns may block on a graphical PolicyKit auth dialog, so
   * they get a much longer readiness budget than a direct spawn.
   */
  private static readonly ELEVATED_READINESS_TIMEOUT_MS = 120000;
  /** pkexec exit codes: authentication failed / prompt dismissed. */
  private static readonly PKEXEC_NOT_AUTHORIZED = 126;
  private static readonly PKEXEC_DISMISSED = 127;
  /** Xray processes spawned as root via pkexec; stopped by closing stdin. */
  private readonly elevatedProcesses = new WeakSet<ChildProcess>();
  /** Windows TUN Xray processes; stopped with Ctrl+Break (see below). */
  private readonly consoleBreakProcesses = new WeakSet<ChildProcess>();
  private readonly consoleBreakRequested = new WeakSet<ChildProcess>();
  private readonly expectedExitProcesses = new WeakSet<ChildProcess>();
  private readonly notifiedUnexpectedExitProcesses =
    new WeakSet<ChildProcess>();
  private stopWaitPromise: Promise<void> | null = null;
  private readonly pendingExitWaits = new Set<Promise<void>>();
  private healthStatus: XrayHealthStatus = {
    state: 'stopped',
    ready: false,
    xrayRunning: false,
    lastStartAt: null,
    lastReadyAt: null,
    lastReadinessCheckAt: null,
    localProxyReachable: null,
    lastFailureAt: null,
    lastFailureReason: null,
    lastReadinessError: null,
  };

  constructor() {
    super();
    this.resourcesPath = getBinResourcesPath();

    logger.info('XrayService', 'Initialized', {
      resourcesPath: this.resourcesPath,
    });
  }

  /**
   * Starts the Xray process with the provided configuration.
   * Stops any existing process before starting a new one.
   *
   * @param {VlessConfig} config - The VLESS server configuration.
   * @param {ConnectionMode} [connectionMode='proxy'] - Whether Xray runs in SOCKS/HTTP proxy mode or TUN mode.
   * @param {XrayStartOptions} [options={}] - Runtime options forwarded to the Xray compiler.
   * @throws {Error} If config generation fails or binary is missing.
   * @returns {Promise<void>} Resolves when process is successfully spawned.
   */
  public async start(
    config: VlessConfig,
    connectionMode: ConnectionMode = 'proxy',
    options: XrayStartOptions = {},
  ): Promise<void> {
    const slot = options.slot ?? 'active';
    const ports = options.ports ?? { ...PRIMARY_RUNTIME_PORTS };

    if (slot === 'active') {
      this.abortStaging();
      this.stop();
      await this.awaitPendingStop();
      this.activePorts = ports;
      this.setHealthStatus({
        state: 'starting',
        ready: false,
        xrayRunning: false,
        localProxyReachable: null,
        lastReadinessCheckAt: null,
        lastReadinessError: null,
      });
    } else {
      this.abortStaging();
      await this.awaitPendingStop();
      this.stagingPorts = ports;
    }

    const userDataPath = app.getPath('userData');
    const configPath = path.join(
      userDataPath,
      slot === 'staging' ? 'config-staging.json' : 'config.json',
    );
    const logPath = path.join(userDataPath, 'xray.log');

    logger.info('XrayService', 'Starting Xray', {
      configPath,
      logPath,
      serverName: config.name,
      serverAddress: `${config.address}:${config.port}`,
      protocol: config.protocol || 'vless',
      transport: config.type || 'tcp',
      security: config.security || 'none',
      connectionMode,
      outboundInterface: options.outboundInterface || null,
      blockDnsLeaks: options.blockDnsLeaks ?? false,
      tunIpv6: options.tunIpv6 ?? null,
    });

    let xrayConfig;
    let startingProvider = false;
    try {
      const via =
        options.guardedVia === undefined
          ? resolveChainVia(config)
          : (options.guardedVia ?? undefined);
      if (
        process.platform === 'darwin' &&
        connectionMode === 'tun' &&
        (config.rawConfig || via?.rawConfig)
      ) {
        throw new Error(
          'macOS VPN requires a structured server profile. Raw Xray JSON cannot run inside a system extension.',
        );
      }
      xrayConfig = XrayConfigCompiler.compile(config, {
        logPath,
        connectionMode,
        outboundInterface: options.outboundInterface,
        blockDnsLeaks: options.blockDnsLeaks,
        tunIpv6: options.tunIpv6,
        tunSplitDefaultRoute: options.tunSplitDefaultRoute,
        ports,
        performanceSettings: configService.getPerformanceSettings(),
        killSwitch: options.guardedVia !== undefined,
        guardedExceptions: options.guardedExceptions,
        // A LAN DNS server is outside the tunnel and would be blocked.
        // Let Xray set a per-link resolver on hosts using systemd-resolved.
        autoSystemDnsToGateway:
          process.platform === 'linux' &&
          options.guardedVia !== undefined &&
          fs.existsSync('/run/systemd/resolve/io.systemd.Resolve') &&
          fs.existsSync('/usr/bin/resolvectl'),
        via,
      });
      if (process.platform === 'darwin' && connectionMode === 'tun') {
        startingProvider = true;
        if (!macVpn || slot !== 'active')
          throw new Error('macOS Network Extension unavailable');
        await macVpn.start(
          xrayConfig,
          options.guardedVia !== undefined,
          options.signal,
        );
        const now = Date.now();
        this.setHealthStatus({
          state: 'running',
          ready: true,
          xrayRunning: true,
          localProxyReachable: null,
          lastStartAt: now,
          lastReadyAt: now,
          lastReadinessCheckAt: now,
          lastFailureAt: null,
          lastFailureReason: null,
          lastReadinessError: null,
        });
        return;
      }
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      const stage = startingProvider
        ? 'macOS VPN startup failed'
        : 'Config generation failed';
      if (slot === 'active') this.markFailed(`${stage}: ${error.message}`);
      logger.error('XrayService', stage, error);
      throw error;
    }

    try {
      await fsPromises.writeFile(
        configPath,
        JSON.stringify(xrayConfig, null, 2),
      );
      logger.info('XrayService', 'Config written to disk');
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      if (slot === 'active') {
        this.markFailed(error.message);
      }
      logger.error('XrayService', 'Failed to write config', error);
      throw error;
    }

    const binName = process.platform === 'win32' ? 'xray.exe' : 'xray';
    const binPath = path.join(this.resourcesPath, binName);

    try {
      await fsPromises.access(binPath, fs.constants.F_OK);
    } catch {
      const error = new Error(`Xray binary not found at: ${binPath}`);
      if (slot === 'active') {
        this.markFailed(error.message);
      }
      logger.error('XrayService', 'Binary not found', error);
      throw error;
    }
    if (process.platform !== 'win32') {
      try {
        await fsPromises.chmod(binPath, 0o755);
      } catch (error) {
        logger.warn(
          'XrayService',
          'Failed to ensure executable mode for Xray binary',
          {
            binPath,
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }
    }

    const busy = await findBusyLoopbackPort([
      ports.socks,
      ports.http,
      ports.api,
    ]);
    if (busy) {
      const error = new Error(
        busy.code === 'EADDRINUSE'
          ? `Port ${busy.port} on 127.0.0.1 is already used by another program (another VPN or proxy client?). Close it and connect again.`
          : `Port ${busy.port} on 127.0.0.1 cannot be used (${busy.code}).`,
      );
      if (slot === 'active') {
        this.markFailed(error.message);
      }
      logger.error('XrayService', 'Local proxy port unavailable', {
        port: busy.port,
        code: busy.code,
        slot,
      });
      throw error;
    }

    const pkexecPath = findPkexecPath();
    const elevate =
      shouldElevateXray({
        platform: process.platform,
        mode: connectionMode,
        isRoot: isProcessRoot(),
        pkexecAvailable: pkexecPath !== null,
      }) && pkexecPath !== null;

    let elevatedCore: ElevatedCore | null = null;
    if (elevate) {
      try {
        elevatedCore = await prepareElevatedCore(
          this.resourcesPath,
          path.join(userDataPath, 'elevated-core'),
        );
      } catch (e) {
        const cause = e instanceof Error ? e.message : String(e);
        const error = new Error(
          `TUN mode could not prepare Xray for root: ${cause}`,
        );
        if (slot === 'active') {
          this.markFailed(error.message);
        }
        logger.error('XrayService', 'Failed to prepare Xray for root', error);
        throw error;
      }
      // Root would create the log as root:root 0600, which the app and every
      // later unprivileged Xray then cannot open; an existing file keeps its
      // owner.
      try {
        await fsPromises.appendFile(logPath, '');
      } catch (error) {
        logger.warn('XrayService', 'Failed to create Xray log before pkexec', {
          logPath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let spawnedProcess: ChildProcess;
    try {
      if (elevate && pkexecPath && elevatedCore) {
        const { command, args } = buildElevatedXrayCommand(
          pkexecPath,
          elevatedCore.binPath,
          configPath,
          elevatedCore.assetDir,
          elevatedCore.sha256,
        );
        // stdin is the kill channel for the root wrapper — keep it a pipe.
        spawnedProcess = spawn(command, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        this.elevatedProcesses.add(spawnedProcess);
        logger.info(
          'XrayService',
          'Spawning Xray elevated via pkexec for TUN',
          {
            pkexecPath,
          },
        );
      } else {
        spawnedProcess = spawn(binPath, ['-c', configPath], {
          env: {
            ...process.env,
            XRAY_LOCATION_ASSET: this.resourcesPath,
          },
          // Windows: a console of its own (and no window), so a Ctrl+Break
          // raised in it for a graceful stop reaches Xray and nothing else.
          windowsHide: true,
        });
        if (process.platform === 'win32' && connectionMode === 'tun') {
          this.consoleBreakProcesses.add(spawnedProcess);
        }
      }
      this.assignSlotProcess(slot, spawnedProcess);
      trackOwnedXrayProcess(spawnedProcess);
      logger.info('XrayService', 'Process spawned', {
        pid: spawnedProcess.pid,
        elevated: elevate,
      });
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      if (slot === 'active') {
        this.markFailed(error.message);
      }
      logger.error('XrayService', 'Spawn failed', error);
      throw error;
    }

    // Xray prints why it refused to start on stdout; keep the tail of it.
    const recentOutput: string[] = [];
    const startupFailure = () => summarizeStartupFailure(recentOutput);
    const onOutput = (stream: 'stdout' | 'stderr', data: Buffer) => {
      const lines: string[] = data
        .toString()
        .split(/\r?\n/)
        .map((line: string) => line.trim())
        .filter(Boolean);
      for (const line of lines) {
        recentOutput.push(line);
        if (recentOutput.length > 20) recentOutput.shift();
        this.logXrayLine(stream, line, config, elevate);
      }
    };
    spawnedProcess.stdout?.on('data', (data: Buffer) =>
      onOutput('stdout', data),
    );
    spawnedProcess.stderr?.on('data', (data: Buffer) =>
      onOutput('stderr', data),
    );

    spawnedProcess.on('close', (code) => {
      const signal = spawnedProcess.signalCode ?? null;
      const wasExpectedExit = this.expectedExitProcesses.has(spawnedProcess);
      const wasActive = this.process === spawnedProcess;
      const wasStaging = this.stagingProcess === spawnedProcess;
      logger.warn('XrayService', 'Process exited', {
        code,
        signal,
        server: config.name,
        serverAddress: `${config.address}:${config.port}`,
        exitCode: code,
        slot: wasStaging ? 'staging' : 'active',
      });
      if (wasStaging) {
        this.stagingProcess = null;
        this.stagingPorts = null;
        return;
      }
      this.maybeEmitUnexpectedExit(spawnedProcess, config, {
        code,
        signal,
        reason: withCause(
          `Xray exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
          startupFailure(),
        ),
      });
      if (wasActive) {
        this.process = null;
      }
      if (wasExpectedExit && this.process === null) {
        this.setHealthStatus({
          state: 'stopped',
          ready: false,
          xrayRunning: false,
          localProxyReachable: false,
        });
      }
    });

    spawnedProcess.on('error', (err) => {
      logger.error('XrayService', 'Process error', {
        error: err.message,
        stack: err.stack,
        server: config.name,
        serverAddress: `${config.address}:${config.port}`,
      });
      if (this.stagingProcess === spawnedProcess) {
        return;
      }
      this.maybeEmitUnexpectedExit(spawnedProcess, config, {
        code: null,
        signal: null,
        reason: `Xray process error: ${err.message}`,
      });
    });

    const readinessTimeoutMs = XrayService.readinessTimeoutMs(
      connectionMode,
      elevate,
    );
    const readinessStartedAt = Date.now();
    try {
      const readiness = await this.awaitLocalProxyReadiness(
        spawnedProcess,
        ports,
        {
          timeoutMs: readinessTimeoutMs,
          elevated: elevate,
          startupFailure,
          signal: options.signal,
        },
      );
      if (!readiness.reachable) {
        const reason =
          readiness.reason ||
          'Xray started but local proxy listeners did not become reachable in time';
        logger.warn('XrayService', 'Local proxy listeners not ready', {
          pid: spawnedProcess.pid,
          connectionMode,
          timeoutMs: readinessTimeoutMs,
        });
        this.dropSpawnedProcess(spawnedProcess, slot);
        if (slot === 'active') {
          this.markFailed(reason);
        }
        throw new Error(reason);
      }
      logger.info('XrayService', 'Local proxy listeners ready', {
        pid: spawnedProcess.pid,
        connectionMode,
        readyAfterMs: Date.now() - readinessStartedAt,
        timeoutMs: readinessTimeoutMs,
      });
      if (slot === 'active' && this.process === spawnedProcess) {
        this.setHealthStatus({
          state: 'running',
          ready: true,
          xrayRunning: true,
          lastStartAt: Date.now(),
          lastReadyAt: Date.now(),
          lastReadinessCheckAt: Date.now(),
          localProxyReachable: true,
          lastFailureAt: null,
          lastFailureReason: null,
          lastReadinessError: null,
        });
      }
    } catch (error) {
      if (
        (slot === 'staging' && this.stagingProcess === spawnedProcess) ||
        (slot === 'active' && this.process === spawnedProcess)
      ) {
        this.dropSpawnedProcess(spawnedProcess, slot);
      }
      if (slot === 'active' && this.healthStatus.state === 'starting') {
        if (options.signal?.aborted) {
          this.setHealthStatus({
            state: 'stopped',
            ready: false,
            xrayRunning: false,
            localProxyReachable: false,
          });
        } else {
          const errorMessage =
            error instanceof Error ? error.message : String(error);
          this.markFailed(errorMessage);
        }
      }
      throw error;
    }
  }

  /**
   * Stops the running Xray process if one exists.
   */
  public stop(): void {
    this.abortStaging();
    if (macVpn?.active && !this.stopWaitPromise) {
      this.setHealthStatus({ state: 'stopping', ready: false });
      const stopped = macVpn.stop().then(() => {
        this.setHealthStatus({
          state: 'stopped',
          ready: false,
          xrayRunning: false,
        });
      });
      this.stopWaitPromise = stopped;
      const clear = () => {
        if (this.stopWaitPromise === stopped) this.stopWaitPromise = null;
      };
      void stopped.then(clear, (error) => {
        clear();
        this.markFailed(
          error instanceof Error ? error.message : 'VPN shutdown failed',
        );
      });
      return;
    }
    if (this.process) {
      const processToStop = this.process;
      logger.info('XrayService', 'Stopping process...');
      this.setHealthStatus({
        state: 'stopping',
        ready: false,
        xrayRunning: false,
      });
      const waitForExit = this.trackDyingProcess(processToStop);
      this.stopWaitPromise = waitForExit;
      void waitForExit.finally(() => {
        if (this.stopWaitPromise === waitForExit) {
          this.stopWaitPromise = null;
        }
      });
      try {
        this.terminateProcess(processToStop);
      } catch (error) {
        logger.warn('XrayService', 'Failed to stop Xray process cleanly', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // `this.process` reference is cleared by the 'close' event handler in
      // `start()`. Until then, `isRunning()` still reports `true` thanks to
      // `stopWaitPromise`, so callers cannot race a half-stopped process.
      // SIGKILL is sent by `waitForProcessExit` if the child does not exit
      // within `STOP_TIMEOUT_MS` (`WINDOWS_TUN_STOP_TIMEOUT_MS` for Windows
      // TUN, which is stopped with Ctrl+Break first).
    }
  }

  /** Give our TUN core a chance to close Wintun before releasing WFP. */
  public stopTunOnExitSync(): void {
    const child = this.process;
    if (!child?.pid || !this.consoleBreakProcesses.has(child)) return;
    this.expectedExitProcesses.add(child);
    if (!XrayService.hasExited(child) && !stopWindowsTunSync(child.pid)) {
      child.kill('SIGKILL');
    }
    this.process = null;
  }

  /**
   * Synchronous best-effort kill for fatal / process-exit paths where we cannot
   * await graceful shutdown. Prefer {@link stop} during normal teardown.
   */
  public killSyncBestEffort(): void {
    this.killProcessSync(this.stagingProcess);
    this.stagingProcess = null;
    this.stagingPorts = null;
    this.killProcessSync(this.process);
    this.process = null;
  }

  /**
   * Checks if the Xray process is currently running.
   * @returns {boolean} True if running, false otherwise.
   */
  public isRunning(): boolean {
    return (
      !!macVpn?.active || this.process !== null || this.stopWaitPromise !== null
    );
  }

  public getActivePid(): number | undefined {
    return this.process?.pid;
  }

  public getActivePorts(): RuntimePorts {
    return { ...this.activePorts };
  }

  public startStaging(
    config: VlessConfig,
    connectionMode: ConnectionMode = 'proxy',
    options: XrayStartOptions = {},
  ): Promise<void> {
    return this.start(config, connectionMode, {
      ...options,
      slot: 'staging',
      ports: options.ports ?? {
        socks: APP_CONSTANTS.PORTS.STAGING_SOCKS,
        http: APP_CONSTANTS.PORTS.STAGING_HTTP,
        api: APP_CONSTANTS.PORTS.STAGING_API,
      },
    });
  }

  public abortStaging(): void {
    const staging = this.stagingProcess;
    if (!staging) {
      this.stagingPorts = null;
      return;
    }
    this.trackDyingProcess(staging);
    try {
      this.terminateProcess(staging);
    } catch {
      // Already gone.
    }
    this.stagingProcess = null;
    this.stagingPorts = null;
  }

  public getHealthStatus(): XrayHealthStatus {
    return {
      ...this.healthStatus,
      xrayRunning:
        (!!macVpn?.active || this.process !== null) &&
        this.healthStatus.state !== 'stopped' &&
        this.healthStatus.state !== 'failed',
    };
  }

  private assignSlotProcess(
    slot: 'active' | 'staging',
    spawnedProcess: ChildProcess,
  ): void {
    if (slot === 'staging') {
      this.stagingProcess = spawnedProcess;
      return;
    }
    this.process = spawnedProcess;
  }

  private dropSpawnedProcess(
    spawnedProcess: ChildProcess,
    slot: 'active' | 'staging',
  ): void {
    this.trackDyingProcess(spawnedProcess);
    try {
      this.terminateProcess(spawnedProcess);
    } catch {
      // Already gone.
    }
    if (slot === 'staging' && this.stagingProcess === spawnedProcess) {
      this.stagingProcess = null;
      this.stagingPorts = null;
    }
    if (slot === 'active' && this.process === spawnedProcess) {
      this.process = null;
    }
  }

  /**
   * Requests termination of a spawned Xray. Elevated (pkexec) children run as
   * root and cannot be signalled by this unprivileged process, so we close the
   * stdin pipe and let the root wrapper SIGTERM Xray on EOF.
   */
  private terminateProcess(child: ChildProcess): void {
    if (this.elevatedProcesses.has(child)) {
      try {
        child.stdin?.end();
      } catch {
        // Pipe already closed.
      }
      try {
        child.stdin?.destroy();
      } catch {
        // Pipe already closed.
      }
      return;
    }
    if (this.consoleBreakProcesses.has(child)) {
      this.requestConsoleBreak(child);
      return;
    }
    child.kill();
  }

  /**
   * Windows TUN: `child.kill()` is TerminateProcess, which skips Xray's
   * `WintunCloseAdapter`. Ctrl+Break lets Xray close its inbounds first. When
   * the event cannot be delivered we kill at once; when Xray does not exit in
   * time, {@link waitForProcessExit} force-kills it.
   */
  private requestConsoleBreak(child: ChildProcess): void {
    if (this.consoleBreakRequested.has(child)) return;
    this.consoleBreakRequested.add(child);
    const pid = child.pid;
    if (pid == null || XrayService.hasExited(child)) {
      child.kill();
      return;
    }
    void sendConsoleBreak(pid).then((delivered) => {
      if (delivered || XrayService.hasExited(child)) return;
      logger.warn('XrayService', 'Graceful Xray stop failed, terminating', {
        pid,
      });
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    });
  }

  private static hasExited(child: ChildProcess): boolean {
    return child.exitCode != null || child.signalCode != null;
  }

  private killProcessSync(child: ChildProcess | null): void {
    if (!child?.pid) return;
    this.expectedExitProcesses.add(child);
    if (this.elevatedProcesses.has(child)) {
      // Root child: closing stdin is the only teardown lever we have.
      try {
        child.stdin?.end();
      } catch {
        // Pipe already closed.
      }
      try {
        child.stdin?.destroy();
      } catch {
        // Pipe already closed.
      }
      return;
    }
    try {
      if (process.platform === 'win32') {
        spawn(
          resolveSystemBinary('taskkill'),
          ['/pid', String(child.pid), '/T', '/F'],
          { windowsHide: true, detached: false, stdio: 'ignore' },
        ).unref();
      } else {
        try {
          process.kill(child.pid, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }
    } catch {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    }
  }

  private maybeEmitUnexpectedExit(
    processRef: ChildProcess,
    config: VlessConfig,
    event: Omit<XrayUnexpectedExitEvent, 'config'>,
  ): void {
    if (
      this.expectedExitProcesses.has(processRef) ||
      this.notifiedUnexpectedExitProcesses.has(processRef)
    ) {
      return;
    }
    this.notifiedUnexpectedExitProcesses.add(processRef);
    this.markFailed(event.reason);
    this.emit('unexpected-exit', {
      ...event,
      config,
    } satisfies XrayUnexpectedExitEvent);
  }

  private markFailed(reason: string): void {
    this.setHealthStatus({
      state: 'failed',
      ready: false,
      xrayRunning: false,
      localProxyReachable: false,
      lastReadinessCheckAt: Date.now(),
      lastFailureAt: Date.now(),
      lastFailureReason: reason,
      lastReadinessError: reason,
    });
  }

  private setHealthStatus(next: Partial<XrayHealthStatus>): void {
    const updatedStatus: XrayHealthStatus = {
      ...this.healthStatus,
      ...next,
    };
    const changed =
      updatedStatus.state !== this.healthStatus.state ||
      updatedStatus.ready !== this.healthStatus.ready ||
      updatedStatus.xrayRunning !== this.healthStatus.xrayRunning ||
      updatedStatus.lastStartAt !== this.healthStatus.lastStartAt ||
      updatedStatus.lastReadyAt !== this.healthStatus.lastReadyAt ||
      updatedStatus.lastReadinessCheckAt !==
        this.healthStatus.lastReadinessCheckAt ||
      updatedStatus.localProxyReachable !==
        this.healthStatus.localProxyReachable ||
      updatedStatus.lastFailureAt !== this.healthStatus.lastFailureAt ||
      updatedStatus.lastFailureReason !== this.healthStatus.lastFailureReason ||
      updatedStatus.lastReadinessError !== this.healthStatus.lastReadinessError;

    this.healthStatus = updatedStatus;
    if (changed) {
      this.emit('health-changed', this.getHealthStatus());
    }
  }

  private static readinessTimeoutMs(
    connectionMode: ConnectionMode,
    elevated: boolean,
  ): number {
    if (elevated) {
      return XrayService.ELEVATED_READINESS_TIMEOUT_MS;
    }
    if (process.platform === 'win32' && connectionMode === 'tun') {
      return XrayService.WINDOWS_TUN_READINESS_TIMEOUT_MS;
    }
    return XrayService.READINESS_TIMEOUT_MS;
  }

  private async awaitLocalProxyReadiness(
    processRef: ChildProcess,
    ports: RuntimePorts,
    options: {
      timeoutMs?: number;
      elevated?: boolean;
      startupFailure?: () => string | null;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ reachable: boolean; reason: string | null }> {
    const readinessTimeoutMs =
      options.timeoutMs ?? XrayService.READINESS_TIMEOUT_MS;
    const elevated = options.elevated ?? false;
    type ProcessEventHandler = (...args: never[]) => void;
    let exitReject: ((error: Error) => void) | null = null;
    const exitPromise = new Promise<never>((_resolve, reject) => {
      exitReject = reject;
    });

    const onCloseDuringStartup = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ) => {
      if (
        elevated &&
        (code === XrayService.PKEXEC_NOT_AUTHORIZED ||
          code === XrayService.PKEXEC_DISMISSED)
      ) {
        exitReject?.(
          new Error(
            'TUN mode requires elevated privileges, but the authorization request was declined or dismissed.',
          ),
        );
        return;
      }
      const wrapperFailure = elevated
        ? describeElevatedWrapperExit(code)
        : null;
      if (wrapperFailure) {
        exitReject?.(new Error(wrapperFailure));
        return;
      }
      exitReject?.(
        new Error(
          withCause(
            `Xray exited during startup (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
            options.startupFailure?.() ?? null,
          ),
        ),
      );
    };
    const onErrorDuringStartup = (error: Error) => {
      exitReject?.(error);
    };
    const onAbort = () => {
      exitReject?.(new Error('Xray start was cancelled'));
    };
    if (options.signal?.aborted) {
      onAbort();
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const withOnce = processRef as ChildProcess & {
      once?: (event: string, listener: ProcessEventHandler) => ChildProcess;
      off?: (event: string, listener: ProcessEventHandler) => ChildProcess;
      removeListener?: (
        event: string,
        listener: ProcessEventHandler,
      ) => ChildProcess;
    };
    withOnce.once?.('close', onCloseDuringStartup);
    withOnce.once?.('error', onErrorDuringStartup);

    const detachExitWatchers = (): void => {
      options.signal?.removeEventListener('abort', onAbort);
      if (typeof withOnce.off === 'function') {
        withOnce.off('close', onCloseDuringStartup);
        withOnce.off('error', onErrorDuringStartup);
        return;
      }
      withOnce.removeListener?.('close', onCloseDuringStartup);
      withOnce.removeListener?.('error', onErrorDuringStartup);
    };

    const pollReady = async (): Promise<{
      reachable: boolean;
      reason: string | null;
    }> => {
      const startedAt = Date.now();
      while (Date.now() - startedAt <= readinessTimeoutMs) {
        if (this.process !== processRef && this.stagingProcess !== processRef) {
          throw new Error(
            'Xray process exited before local proxy listeners became ready',
          );
        }

        const [socksReady, httpReady] = await Promise.all([
          probeTcpPort(
            ports.socks,
            '127.0.0.1',
            XrayService.READINESS_PROBE_TIMEOUT_MS,
          ),
          probeTcpPort(
            ports.http,
            '127.0.0.1',
            XrayService.READINESS_PROBE_TIMEOUT_MS,
          ),
        ]);
        const reachable = socksReady && httpReady;
        const checkedAt = Date.now();

        if (reachable) {
          this.setHealthStatus({
            lastReadinessCheckAt: checkedAt,
            localProxyReachable: true,
            lastReadinessError: null,
            lastReadyAt: checkedAt,
          });
          return { reachable: true, reason: null };
        }

        this.setHealthStatus({
          lastReadinessCheckAt: checkedAt,
          localProxyReachable: false,
          lastReadinessError: 'Local proxy listeners are not reachable yet',
        });
        await new Promise((resolve) =>
          setTimeout(resolve, XrayService.READINESS_RETRY_MS),
        );
      }

      return {
        reachable: false,
        reason:
          'Xray started but local proxy listeners did not become reachable in time',
      };
    };

    try {
      return await Promise.race([pollReady(), exitPromise]);
    } finally {
      detachExitWatchers();
    }
  }

  private logXrayLine(
    stream: 'stdout' | 'stderr',
    line: string,
    config: VlessConfig,
    elevated = false,
  ): void {
    const normalized = line.toLowerCase();
    const metadata = {
      stream,
      data: line,
      server: config.name,
      serverAddress: `${config.address}:${config.port}`,
    };

    if (
      normalized.includes('[error]') ||
      normalized.includes('failed to start')
    ) {
      logger.error('XrayService', 'Xray runtime error', metadata);
      return;
    }

    // Elevated stderr also carries the root wrapper's sh and cp errors (e.g.
    // `Permission denied`), the only trace of why a root start failed.
    if (
      normalized.includes('[warning]') ||
      normalized.includes('deprecated') ||
      (elevated && stream === 'stderr')
    ) {
      logger.warn('XrayService', 'Xray runtime warning', metadata);
      return;
    }

    logger.debug('XrayService', 'Xray runtime output', metadata);
  }

  private trackDyingProcess(processRef: ChildProcess): Promise<void> {
    this.expectedExitProcesses.add(processRef);
    const waitForExit = this.waitForProcessExit(processRef);
    this.pendingExitWaits.add(waitForExit);
    void waitForExit.finally(() => {
      this.pendingExitWaits.delete(waitForExit);
    });
    return waitForExit;
  }

  public async awaitPendingStop(): Promise<void> {
    const waits = [this.stopWaitPromise, ...this.pendingExitWaits].filter(
      (wait): wait is Promise<void> => wait != null,
    );
    if (waits.length === 0) {
      return;
    }
    await Promise.all(waits);
  }

  private waitForProcessExit(processRef: ChildProcess): Promise<void> {
    return awaitChildExit(
      processRef,
      (child) => this.killProcessSync(child as ChildProcess),
      {
        timeoutMs: this.consoleBreakProcesses.has(processRef)
          ? XrayService.WINDOWS_TUN_STOP_TIMEOUT_MS
          : XrayService.STOP_TIMEOUT_MS,
        killGraceMs: XrayService.KILL_GRACE_MS,
      },
    );
  }
}

export const xrayService = new XrayService();
