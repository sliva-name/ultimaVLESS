import { describe, expect, it, vi } from 'vitest';
import { makeServer } from '@/test/factories';
import { ConnectionManager } from '@/main/domain/connection/ConnectionManager';
import { disconnectOptionsForQuit } from '@/main/runtime/appLifecycle';
import { ConnectionOperationAbortedError } from '@/main/domain/connection/abort';
import {
  activeServerIdFromState,
  connectionStateToSessionPhase,
  isConnectionStateInFlight,
  lastErrorFromState,
  type ConnectionState,
} from '@/main/domain/connection/ConnectionState';
import { createAutoSwitchPolicy } from '@/main/domain/connection/ConnectionPolicy';
import { SessionPolicyState } from '@/main/domain/connection/SessionPolicyState';
import type { ConnectionMode } from '@/shared/types';
import {
  isSessionPhaseCancellable,
  isSessionPhaseInFlight,
  isSessionPhaseSelectable,
  type SessionPhase,
} from '@/shared/ipc';

vi.mock('@/main/services/ConfigService', () => ({
  configService: { getAutoSwitchingEnabled: () => true },
}));
vi.mock('@/main/services/ConnectionMonitorService', () => ({
  connectionMonitorService: {},
}));
vi.mock('@/main/services/PrivilegeService', () => ({
  hasTunPrivileges: vi.fn(),
  requestTunPrivilegesRelaunch: vi.fn(),
}));
vi.mock('@/main/services/SystemProxyService', () => ({
  systemProxyService: {},
}));
vi.mock('@/main/services/TunRouteService', () => ({ tunRouteService: {} }));
vi.mock('@/main/services/XrayService', () => ({ xrayService: {} }));

function createSession(overrides: Partial<any> = {}) {
  const server = makeServer({ uuid: 'server-1' });
  const start = vi.fn(async () => undefined);
  const stop = vi.fn(async () => undefined);
  const switchRuntime = vi.fn(async () => undefined);
  const deps = {
    app: {
      quitForElevatedRelaunch: vi.fn(),
    },
    constants: { ports: { http: 10809, socks: 10808, api: 10810 } },
    configService: {
      getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
      setSelectedServerId: vi.fn(),
      setPendingTunReconnect: vi.fn(),
      consumePendingTunReconnect: vi.fn(() => null),
      peekPendingTunReconnect: vi.fn(() => null),
      clearPendingTunReconnect: vi.fn(),
    },
    connectionMonitorService: {
      startMonitoring: vi.fn(),
      stopMonitoring: vi.fn(),
      pauseProbes: vi.fn(),
      notifySwitching: vi.fn(),
      setProbeTarget: vi.fn(),
      noteFailure: vi.fn(),
      recheckBeforeSwitch: vi.fn(async () => 'still-failing'),
    },
    hasTunPrivileges: vi.fn(async () => true),
    requestTunPrivilegesRelaunch: vi.fn(async () => false),
    proxyService: {},
    routeService: {
      isSupported: vi.fn(() => true),
      getUnsupportedReason: vi.fn(() => null),
    },
    coreService: {
      isRunning: vi.fn(() => false),
    },
    isHostOffline: vi.fn(async () => false),
    runtime: {
      start,
      stop,
      switch: switchRuntime,
      status: vi.fn(() => ({ xrayRunning: false })),
    },
    ...overrides,
  };

  const configService = deps.configService as Record<string, unknown>;
  configService.getAutoSwitchingEnabled ??= vi.fn(() => true);
  configService.setAutoSwitchingEnabled ??= vi.fn();

  if (!overrides.serverRepository) {
    const listServers = () => {
      const fromConfig = (
        deps.configService as { getServers?: () => (typeof server)[] }
      ).getServers;
      return typeof fromConfig === 'function' ? fromConfig() : [server];
    };
    (deps as { serverRepository: unknown }).serverRepository = {
      get: (id: string) => listServers().find((item) => item.uuid === id),
      list: () => listServers(),
      saveAll: vi.fn(),
    };
  }

  return {
    session: new ConnectionManager(deps as any),
    deps,
    server,
    start,
    stop,
    switchRuntime,
  };
}

describe('session lifecycle', () => {
  it('keeps the refreshed server ID when an in-flight connection finishes', async () => {
    const previous = makeServer({ uuid: 'old-id', name: 'Frankfurt' });
    const next = { ...previous, uuid: 'new-id' };
    let current = previous;
    const { session, start, deps } = createSession({
      serverRepository: {
        list: () => [current],
        get: (id: string) => (id === current.uuid ? current : undefined),
        saveAll: vi.fn(),
      },
    });
    start.mockImplementationOnce(async () => {
      current = next;
      expect(session.reconcileActiveServer([next], [previous])).toBe(next.uuid);
    });
    await session.connect(previous.uuid);
    expect
      .soft(activeServerIdFromState(session.getConnectionState()))
      .toBe(next.uuid);
    expect
      .soft(deps.configService.setSelectedServerId)
      .toHaveBeenLastCalledWith(next.uuid);
    expect(
      deps.connectionMonitorService.startMonitoring,
    ).toHaveBeenLastCalledWith(next);
  });

  it.each(['scheduled', 'running'])(
    'releases the block on Disconnect while a background recheck is %s',
    async (phase) => {
      const guard = { status: 'active', unlock: vi.fn() };
      const { session, server, deps, switchRuntime } = createSession({
        guard,
        configService: {
          getConnectionMode: () => 'tun',
          getPerformanceSettings: () => ({ tunKillSwitch: true }),
          setSelectedServerId: vi.fn(),
          clearPendingTunReconnect: vi.fn(),
        },
      });
      await session.connect(server.uuid);
      vi.useFakeTimers();
      try {
        await session.handleHealthFailure({
          server,
          reason: 'tunnel timeout',
          blocking: true,
          tunnelProbe: true,
        });
        const probe = Promise.withResolvers<string>();
        const recheck = deps.connectionMonitorService.recheckBeforeSwitch;
        recheck.mockReturnValueOnce(probe.promise);
        if (phase === 'running') await vi.advanceTimersByTimeAsync(2_000);
        expect(recheck).toHaveBeenCalledTimes(phase === 'running' ? 1 : 0);
        expect(session.getPhase()).toBe('connected');
        await session.disconnect();
        probe.resolve('still-failing');
        await vi.runAllTimersAsync();
        expect(session.getPhase()).toBe('idle');
        expect(guard.unlock).toHaveBeenCalledOnce();
        expect(switchRuntime).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('skips a fallback removed by a subscription refresh during a pending recheck', async () => {
    const active = makeServer({ uuid: 'active', security: 'tls' });
    const fallback = makeServer({
      uuid: 'deleted',
      address: 'old.example',
      security: 'tls',
    });
    let current = [active, fallback];
    const { session, switchRuntime } = createSession({
      serverRepository: {
        list: () => current,
        get: (id: string) => current.find((s) => s.uuid === id),
        saveAll: vi.fn(),
      },
    });
    await session.connect(active.uuid);
    vi.useFakeTimers();
    try {
      await session.handleHealthFailure({
        server: active,
        reason: 'tunnel timeout',
        blocking: true,
        tunnelProbe: true,
      });
      current = [active];
      session.reconcileActiveServer(current, [active, fallback]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(switchRuntime).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ server: active }),
        expect.any(AbortSignal),
      );
      expect(session.getPhase()).toBe('connected');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { scenario: 'retains a fallback', target: 'backup' },
    { scenario: 'replaces the fallback', target: 'replacement' },
    { scenario: 'leaves no servers', target: null },
  ])(
    'handles removal of the active subscription during a recheck when the catalog $scenario',
    async ({ target }) => {
      const profile = (uuid: string) =>
        makeServer({
          uuid,
          subscriptionId: uuid,
          address: uuid + '.example',
          security: 'tls',
        });
      const active = profile('active');
      let catalog = [active, profile('backup')];
      const { session, deps, switchRuntime, stop } = createSession({
        serverRepository: {
          list: () => catalog,
          get: (id: string) => catalog.find((s) => s.uuid === id),
          saveAll: vi.fn(),
        },
      });
      await session.connect(active.uuid);
      vi.useFakeTimers();
      try {
        const probe = Promise.withResolvers<string>();
        const recheck = deps.connectionMonitorService.recheckBeforeSwitch;
        recheck.mockReturnValueOnce(probe.promise);
        await session.handleHealthFailure({
          server: active,
          reason: 'tunnel timeout',
          blocking: true,
          tunnelProbe: true,
        });
        await vi.advanceTimersByTimeAsync(2_000);
        expect(recheck).toHaveBeenCalledOnce();

        // Disabling a subscription drops its rows without ending the session.
        catalog = target ? [profile(target)] : [];
        probe.resolve('still-failing');
        await vi.runAllTimersAsync();

        if (!target) {
          expect(switchRuntime).not.toHaveBeenCalled();
          expect(stop).toHaveBeenCalledOnce();
          expect(session.getPhase()).toBe('failed');
          return;
        }
        expect(switchRuntime).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ server: catalog[0] }),
          expect.any(AbortSignal),
        );
        expect(stop).not.toHaveBeenCalled();
        expect(session.getConnectionState()).toMatchObject({
          type: 'connected',
          serverId: target,
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('checks remaining candidates between attempts and commits a remapped winner', async () => {
    const [active, first, removed, last] = [
      'active',
      'first',
      'removed',
      'last',
    ].map((uuid) => makeServer({ uuid, security: 'tls' }));
    let current = [active, first, removed, last];
    const { session, switchRuntime, deps } = createSession({
      serverRepository: {
        list: () => current,
        get: (id: string) => current.find((s) => s.uuid === id),
        saveAll: vi.fn(),
      },
    });
    const refreshed = { ...last, uuid: 'new-id' };
    switchRuntime
      .mockImplementationOnce(async () => {
        const previous = current;
        current = [active, first, last];
        session.reconcileActiveServer(current, previous);
        throw new Error('first failed');
      })
      .mockImplementationOnce(async () => {
        const previous = current;
        current = [active, first, refreshed];
        session.reconcileActiveServer(current, previous);
      });
    await session.connect(active.uuid);
    vi.useFakeTimers();
    try {
      await session.handleHealthFailure({
        server: active,
        reason: 'timeout',
        blocking: true,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(switchRuntime).toHaveBeenCalledTimes(2);
      expect(switchRuntime).toHaveBeenLastCalledWith(
        expect.objectContaining({ server: last }),
        expect.any(AbortSignal),
      );
      expect(session.getConnectionState()).toMatchObject({
        type: 'connected',
        serverId: refreshed.uuid,
      });
      expect(deps.configService.setSelectedServerId).toHaveBeenLastCalledWith(
        refreshed.uuid,
      );
      expect(
        deps.connectionMonitorService.startMonitoring,
      ).toHaveBeenLastCalledWith(refreshed);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps WFP after losing the only server, on crash cleanup and during updates', async () => {
    const guard = { status: 'active', unlock: vi.fn() };
    const { session, server, stop, start } = createSession({
      guard,
      configService: {
        getConnectionMode: () => 'tun',
        getPerformanceSettings: () => ({ tunKillSwitch: true }),
        clearPendingTunReconnect: vi.fn(),
        setSelectedServerId: vi.fn(),
      },
    });
    await session.connect(server.uuid);
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ protectTun: true }),
      expect.any(AbortSignal),
    );
    await session.handleRuntimeFailure('Xray exited');
    expect(session.getPhase()).toBe('failed');
    expect(stop).toHaveBeenCalled();
    await session.disconnect(disconnectOptionsForQuit('update', 'win32'));
    expect(guard.unlock).not.toHaveBeenCalled();
    await session.disconnect();
    expect(guard.unlock).toHaveBeenCalledTimes(1);
  });

  it('releases WFP only after the TUN core has stopped on Windows tray quit', async () => {
    const guard = { status: 'active', unlock: vi.fn() };
    const { session, stop, server } = createSession({
      guard,
      configService: {
        getConnectionMode: () => 'tun',
        getPerformanceSettings: () => ({ tunKillSwitch: true }),
        clearPendingTunReconnect: vi.fn(),
        setSelectedServerId: vi.fn(),
      },
    });
    await session.connect(server.uuid);
    const stopped = Promise.withResolvers<undefined>();
    stop.mockImplementationOnce(() => stopped.promise);
    const quit = session.disconnect(disconnectOptionsForQuit('user', 'win32'));
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    expect(guard.unlock).not.toHaveBeenCalled();
    stopped.resolve(undefined);
    await quit;
    expect(guard.unlock).toHaveBeenCalledOnce();
    expect(session.getPhase()).toBe('idle');
  });

  it('releases a parked Windows block on quit even after a failed connection', async () => {
    const guard = { status: 'recovery', unlock: vi.fn() };
    const { session } = createSession({ guard });
    await session.cleanupAfterFailure('offline');
    expect(guard.unlock).not.toHaveBeenCalled();
    await session.disconnect(disconnectOptionsForQuit('user', 'win32'));
    expect(guard.unlock).toHaveBeenCalledOnce();
  });

  it('keeps the Kill Switch across exhausted auto-switch candidates', async () => {
    const guard = { status: 'active', unlock: vi.fn() };
    const next = makeServer({ uuid: 'fallback', security: 'tls' });
    const { session, server, switchRuntime } = createSession({
      guard,
      configService: {
        getServers: () => [server, next],
        getConnectionMode: () => 'tun',
        getPerformanceSettings: () => ({ tunKillSwitch: true }),
        clearPendingTunReconnect: vi.fn(),
        setSelectedServerId: vi.fn(),
      },
    });
    await session.connect(server.uuid);
    switchRuntime.mockRejectedValue(new Error('offline'));
    vi.useFakeTimers();
    try {
      await session.handleHealthFailure({
        server,
        blocking: true,
        reason: 'timeout',
      });
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }
    expect(switchRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ protectTun: true, server: next }),
      expect.any(AbortSignal),
    );
    expect(session.getPhase()).toBe('failed');
    expect(guard.unlock).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'quit'])(
    'handles %s during a Windows server switch',
    async (action) => {
      const guard = { status: 'active', unlock: vi.fn() };
      const { session, server, switchRuntime } = createSession({
        guard,
        configService: {
          getConnectionMode: () => 'tun',
          getPerformanceSettings: () => ({ tunKillSwitch: true }),
          clearPendingTunReconnect: vi.fn(),
          setSelectedServerId: vi.fn(),
        },
      });
      await session.connect(server.uuid);
      const finish = Promise.withResolvers<undefined>();
      switchRuntime.mockReturnValue(finish.promise);
      const switching = session.switchToServer(makeServer({ uuid: 'other' }));
      await vi.waitFor(() => expect(switchRuntime).toHaveBeenCalled());
      const cancel = session.disconnect(
        action === 'quit'
          ? disconnectOptionsForQuit('user', 'win32')
          : undefined,
      );
      finish.resolve(undefined);
      await expect(switching).rejects.toBeInstanceOf(
        ConnectionOperationAbortedError,
      );
      await cancel;
      expect(session.getPhase()).toBe('idle');
      if (action === 'cancel') {
        expect(guard.unlock).not.toHaveBeenCalled();
        await session.disconnect();
      }
      expect(guard.unlock).toHaveBeenCalledOnce();
    },
  );

  it('connects through the runtime and arms health probes', async () => {
    const { session, deps, server, start, stop } = createSession();

    await session.connect(server.uuid);

    expect(start).toHaveBeenCalledWith(
      {
        server,
        mode: 'proxy',
        ports: { http: 10809, socks: 10808, api: 10810 },
      },
      expect.any(AbortSignal),
    );
    expect(stop).not.toHaveBeenCalled();
    expect(deps.configService.setSelectedServerId).toHaveBeenCalledWith(
      server.uuid,
    );
    expect(deps.connectionMonitorService.startMonitoring).toHaveBeenCalledWith(
      server,
    );
    expect(session.isBusy()).toBe(false);
    expect(session.getPhase()).toBe('connected');
    expect(session.getConnectionState()).toEqual({
      type: 'connected',
      serverId: server.uuid,
      mode: 'proxy',
    });
  });

  it('reconnects when session is connected but the data plane is down', async () => {
    const { session, server, start } = createSession();
    await session.connect(server.uuid);
    expect(start).toHaveBeenCalledTimes(1);

    await session.connect(server.uuid);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('skips connect when the same server is already live', async () => {
    const start = vi.fn(async () => undefined);
    const { session, server } = createSession({
      runtime: {
        start,
        stop: vi.fn(async () => undefined),
        switch: vi.fn(async () => undefined),
        status: vi.fn(() => ({ xrayRunning: true })),
      },
    });

    await session.connect(server.uuid);
    await session.connect(server.uuid);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('emits connecting → connected → disconnecting → idle', async () => {
    const { session, server } = createSession();
    const phases: SessionPhase[] = [];
    session.on('phase-changed', (phase: SessionPhase) => {
      phases.push(phase);
    });

    await session.connect(server.uuid);
    await session.disconnect();

    expect(phases).toEqual([
      'connecting',
      'connected',
      'disconnecting',
      'idle',
    ]);
  });

  it('is already disconnecting when probes stop synchronously', async () => {
    const phasesAtStop: SessionPhase[] = [];
    const { session, deps, server } = createSession({
      connectionMonitorService: {
        startMonitoring: vi.fn(),
        stopMonitoring: vi.fn(() => {
          phasesAtStop.push(session.getPhase());
          expect(session.isBusy()).toBe(true);
        }),
        notifySwitching: vi.fn(),
        setProbeTarget: vi.fn(),
        noteFailure: vi.fn(),
      },
    });

    await session.connect(server.uuid);
    await session.disconnect();

    expect(deps.connectionMonitorService.stopMonitoring).toHaveBeenCalled();
    expect(phasesAtStop).toEqual(['disconnecting']);
    expect(session.getPhase()).toBe('idle');
  });

  it('failure cleanup tears the stack down and lands on failed', async () => {
    const { session, stop } = createSession();
    const phases: SessionPhase[] = [];
    session.on('phase-changed', (phase: SessionPhase) => {
      phases.push(phase);
    });

    await session.connect(makeServer({ uuid: 'server-1' }).uuid);
    phases.length = 0;
    await session.cleanupAfterFailure();

    expect(stop).toHaveBeenCalled();
    expect(phases).toEqual(['disconnecting', 'failed']);
    expect(session.getPhase()).toBe('failed');
    expect(session.getLastError()).toBe('Connection cleanup');
  });

  it('uses the platform privilege path for TUN and keeps connecting across UAC', async () => {
    const { session, deps, server, start } = createSession({
      configService: {
        getServers: vi.fn(() => [makeServer({ uuid: 'server-1' })]),
        getConnectionMode: vi.fn((): ConnectionMode => 'tun'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
      hasTunPrivileges: vi.fn(async () => false),
      requestTunPrivilegesRelaunch: vi.fn(async () => true),
    });

    if (process.platform === 'win32') {
      await expect(session.connect(server.uuid)).rejects.toMatchObject({
        relaunched: true,
      });
      expect(deps.configService.setPendingTunReconnect).toHaveBeenCalledWith(
        server.uuid,
      );
      expect(deps.app.quitForElevatedRelaunch).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
      expect(session.getPhase()).toBe('connecting');
    } else {
      await expect(session.connect(server.uuid)).rejects.toThrow(
        process.platform === 'linux'
          ? /elevated privileges/
          : /root privileges/,
      );
      expect(deps.configService.setPendingTunReconnect).not.toHaveBeenCalled();
      expect(deps.app.quitForElevatedRelaunch).not.toHaveBeenCalled();
    }
  });

  it('connects TUN without relaunch when privileges are already available', async () => {
    const { session, deps, server, start } = createSession({
      configService: {
        getServers: vi.fn(() => [makeServer({ uuid: 'server-1' })]),
        getConnectionMode: vi.fn((): ConnectionMode => 'tun'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
      // On Linux this is true when pkexec is available (Xray is elevated at
      // spawn time); on Windows it is true when already running elevated.
      hasTunPrivileges: vi.fn(async () => true),
      requestTunPrivilegesRelaunch: vi.fn(async () => false),
    });

    await session.connect(server.uuid);

    expect(start).toHaveBeenCalled();
    expect(deps.requestTunPrivilegesRelaunch).not.toHaveBeenCalled();
    expect(deps.app.quitForElevatedRelaunch).not.toHaveBeenCalled();
    expect(session.getPhase()).toBe('connected');
  });

  it('waits for startup network recovery before touching the stack', async () => {
    let releaseRecovery: () => void = () => undefined;
    const recovery = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    const { session, server, start } = createSession({
      recoveryGate: { awaitNetworkRecovery: () => recovery },
    });

    const connecting = session.connect(server.uuid);
    await Promise.resolve();
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    expect(session.getPhase()).toBe('connecting');

    releaseRecovery();
    await connecting;

    expect(start).toHaveBeenCalledTimes(1);
    expect(session.getPhase()).toBe('connected');
  });

  it('preserves pending TUN reconnect across shutdown disconnect', async () => {
    const clearPendingTunReconnect = vi.fn();
    const { session, server } = createSession({
      configService: {
        getServers: vi.fn(() => [server]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect,
      },
    });

    await session.connect(server.uuid);
    clearPendingTunReconnect.mockClear();
    await session.disconnect(
      disconnectOptionsForQuit('elevated-relaunch', 'win32'),
    );

    expect(clearPendingTunReconnect).not.toHaveBeenCalled();
    expect(session.getPhase()).toBe('idle');
  });

  it('clears pending TUN reconnect on user disconnect', async () => {
    const clearPendingTunReconnect = vi.fn();
    const { session, server } = createSession({
      configService: {
        getServers: vi.fn(() => [server]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect,
      },
    });

    await session.connect(server.uuid);
    clearPendingTunReconnect.mockClear();
    await session.disconnect();

    expect(clearPendingTunReconnect).toHaveBeenCalledTimes(1);
  });

  it('switches through runtime.switch and retargets probes', async () => {
    const next = makeServer({ uuid: 'server-2', security: 'tls' });
    const { session, server, start, switchRuntime, deps } = createSession({
      configService: {
        getServers: vi.fn(() => [server, next]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
    });

    await session.connect(server.uuid);
    start.mockClear();
    await session.switchToServer(next);

    expect(start).not.toHaveBeenCalled();
    expect(switchRuntime).toHaveBeenCalledWith(
      {
        server: next,
        mode: 'proxy',
        ports: { http: 10809, socks: 10808, api: 10810 },
      },
      expect.any(AbortSignal),
    );
    expect(session.getConnectionState()).toEqual({
      type: 'connected',
      serverId: next.uuid,
      mode: 'proxy',
    });
    expect(deps.connectionMonitorService.pauseProbes).toHaveBeenCalled();
    expect(deps.connectionMonitorService.startMonitoring).toHaveBeenCalledWith(
      next,
    );
  });

  it('reconnects a connected session in the newly picked mode', async () => {
    let mode: ConnectionMode = 'proxy';
    const { session, server, start, deps } = createSession({
      configService: {
        getConnectionMode: vi.fn(() => mode),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
    });

    await session.connect(server.uuid);
    start.mockClear();
    mode = 'tun';
    await session.reconnect();

    // The normal connect path: TUN privileges are checked again.
    expect(deps.hasTunPrivileges).toHaveBeenCalled();
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ server, mode: 'tun' }),
      expect.any(AbortSignal),
    );
    expect(session.getConnectionState()).toEqual({
      type: 'connected',
      serverId: server.uuid,
      mode: 'tun',
    });
  });

  it('does not reconnect a session that is not connected', async () => {
    const { session, start } = createSession();

    await session.reconnect();

    expect(start).not.toHaveBeenCalled();
    expect(session.getConnectionState()).toEqual({ type: 'disconnected' });
  });

  it('auto-switches on a blocking health failure', async () => {
    const next = makeServer({ uuid: 'server-2', security: 'tls' });
    const { session, server, switchRuntime, deps } = createSession({
      configService: {
        getServers: vi.fn(() => [server, next]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
    });

    await session.connect(server.uuid);
    vi.useFakeTimers();
    try {
      await session.handleHealthFailure({
        server,
        reason: 'endpoint blocked',
        blocking: true,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }

    expect(switchRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ server: next, mode: 'proxy' }),
      expect.any(AbortSignal),
    );
    expect(deps.connectionMonitorService.notifySwitching).toHaveBeenCalledWith(
      next,
      server.name,
    );
    expect(deps.connectionMonitorService.pauseProbes).toHaveBeenCalled();
    expect(deps.connectionMonitorService.startMonitoring).toHaveBeenCalledWith(
      next,
    );
  });

  it('auto-switch skips public VLESS profiles that Xray would reject', async () => {
    const insecure = makeServer({
      uuid: 'insecure',
      ping: 5,
      security: 'none',
      address: '1.2.3.4',
    });
    const next = makeServer({
      uuid: 'secure',
      ping: 80,
      security: 'tls',
    });
    const { session, server, switchRuntime, deps } = createSession({
      configService: {
        getServers: vi.fn(() => [server, insecure, next]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
    });

    await session.connect(server.uuid);
    vi.useFakeTimers();
    try {
      await session.handleHealthFailure({
        server,
        reason: 'endpoint blocked',
        blocking: true,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }

    expect(switchRuntime).toHaveBeenCalledTimes(1);
    expect(switchRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ server: next, mode: 'proxy' }),
      expect.any(AbortSignal),
    );
    expect(switchRuntime).not.toHaveBeenCalledWith(
      expect.objectContaining({ server: insecure }),
      expect.any(AbortSignal),
    );
    expect(deps.configService.setSelectedServerId).toHaveBeenCalledWith(
      next.uuid,
    );
  });

  it('auto-switch lands on the successful candidate, not the first one', async () => {
    const first = makeServer({ uuid: 'server-2', ping: 10, security: 'tls' });
    const second = makeServer({ uuid: 'server-3', ping: 20, security: 'tls' });
    const { session, server, switchRuntime, deps } = createSession({
      configService: {
        getServers: vi.fn(() => [server, first, second]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
    });

    switchRuntime.mockImplementation(
      async (spec: { server: { uuid: string } }) => {
        if (spec.server.uuid === first.uuid) {
          throw new Error(
            'Config generation failed: VLESS requires TLS/REALITY',
          );
        }
      },
    );

    await session.connect(server.uuid);
    vi.useFakeTimers();
    try {
      await session.handleHealthFailure({
        server,
        reason: 'endpoint blocked',
        blocking: true,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }

    expect(switchRuntime).toHaveBeenCalledTimes(2);
    expect(session.getConnectionState()).toEqual({
      type: 'connected',
      serverId: second.uuid,
      mode: 'proxy',
    });
    expect(deps.configService.setSelectedServerId).toHaveBeenCalledWith(
      second.uuid,
    );
    expect(deps.connectionMonitorService.startMonitoring).toHaveBeenCalledWith(
      second,
    );
  });

  it('stops auto-switch when the time budget is exhausted', async () => {
    const candidates = Array.from({ length: 6 }, (_, index) =>
      makeServer({
        uuid: `candidate-${index}`,
        ping: index + 1,
        security: 'tls',
      }),
    );
    const { session, server, switchRuntime, stop } = createSession({
      configService: {
        getServers: vi.fn(() => [server, ...candidates]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
    });

    switchRuntime.mockImplementation(async () => {
      vi.advanceTimersByTime(20_000);
      throw new Error('Post-switch traffic validation failed');
    });

    await session.connect(server.uuid);
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    try {
      await session.handleHealthFailure({
        server,
        reason: 'endpoint blocked',
        blocking: true,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }

    expect(switchRuntime).toHaveBeenCalledTimes(3);
    expect(stop).toHaveBeenCalled();
    expect(session.getPhase()).toBe('failed');
    expect(session.getLastError()).toBe(
      'Auto-switch stopped: time budget exhausted',
    );
  });

  it('does not block auto-switch candidates when the host is offline', async () => {
    const first = makeServer({ uuid: 'server-2', ping: 10, security: 'tls' });
    const second = makeServer({ uuid: 'server-3', ping: 20, security: 'tls' });
    const isHostOffline = vi.fn(async () => true);
    const { session, server, switchRuntime } = createSession({
      isHostOffline,
      configService: {
        getServers: vi.fn(() => [server, first, second]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
    });

    switchRuntime.mockRejectedValue(
      new Error('Post-switch traffic validation failed'),
    );

    await session.connect(server.uuid);
    vi.useFakeTimers();
    try {
      await session.handleHealthFailure({
        server,
        reason: 'endpoint blocked',
        blocking: true,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }

    expect(switchRuntime).toHaveBeenCalledTimes(1);
    expect(session.getBlockedServerIds()).toEqual([server.uuid]);
    expect(session.getPhase()).toBe('failed');
    expect(session.getLastError()).toBe(
      'Auto-switch aborted: host internet unavailable',
    );
  });

  it.each(['recovered', 'host-offline'] as const)(
    'calls auto-switch off when the pre-switch recheck says %s',
    async (verdict) => {
      const next = makeServer({ uuid: 'server-2', security: 'tls' });
      const { session, server, switchRuntime, deps } = createSession({
        configService: {
          getServers: vi.fn(() => [server, next]),
          getConnectionMode: vi.fn((): ConnectionMode => 'tun'),
          setSelectedServerId: vi.fn(),
          setPendingTunReconnect: vi.fn(),
          clearPendingTunReconnect: vi.fn(),
        },
      });
      deps.connectionMonitorService.recheckBeforeSwitch.mockResolvedValue(
        verdict,
      );

      await session.connect(server.uuid);
      vi.useFakeTimers();
      try {
        await session.handleHealthFailure({
          server,
          reason: 'endpoint blocked',
          blocking: true,
        });
        expect(session.getBlockedServerIds()).toEqual([server.uuid]);
        await vi.advanceTimersByTimeAsync(2_000);
        await vi.runAllTimersAsync();

        expect(switchRuntime).not.toHaveBeenCalled();
        expect(
          deps.connectionMonitorService.notifySwitching,
        ).not.toHaveBeenCalled();
        expect(session.getBlockedServerIds()).toEqual([]);
        expect(session.getConnectionState()).toEqual({
          type: 'connected',
          serverId: server.uuid,
          mode: 'tun',
        });

        // The policy is re-armed: a later failure is handled again.
        await session.handleHealthFailure({
          server,
          reason: 'endpoint blocked',
          blocking: true,
        });
        await vi.runAllTimersAsync();
      } finally {
        vi.useRealTimers();
      }

      expect(
        deps.connectionMonitorService.recheckBeforeSwitch,
      ).toHaveBeenCalledTimes(2);
    },
  );

  it('does not auto-switch away from a server the user picked during the recheck', async () => {
    const next = makeServer({ uuid: 'server-2', security: 'tls' });
    const picked = makeServer({ uuid: 'server-3', security: 'tls' });
    const { session, server, switchRuntime, deps } = createSession({
      configService: {
        getServers: vi.fn(() => [server, next, picked]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
    });
    let finishRecheck: (verdict: 'still-failing') => void = () => undefined;
    deps.connectionMonitorService.recheckBeforeSwitch.mockReturnValue(
      new Promise((resolve) => {
        finishRecheck = resolve;
      }),
    );

    await session.connect(server.uuid);
    vi.useFakeTimers();
    try {
      await session.handleHealthFailure({
        server,
        reason: 'endpoint blocked',
        blocking: true,
      });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(
        deps.connectionMonitorService.recheckBeforeSwitch,
      ).toHaveBeenCalledTimes(1);

      await session.connect(picked.uuid);
      finishRecheck('still-failing');
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }

    expect(switchRuntime).not.toHaveBeenCalled();
    expect(session.getConnectionState()).toEqual({
      type: 'connected',
      serverId: picked.uuid,
      mode: 'proxy',
    });
  });

  it('disconnects to failed when auto-switch is off', async () => {
    const { session, server, stop, deps } = createSession();

    await session.connect(server.uuid);
    session.setAutoSwitchingEnabled(false);
    await session.handleHealthFailure({
      server,
      reason: 'endpoint blocked',
      blocking: true,
    });

    expect(stop).toHaveBeenCalled();
    expect(deps.connectionMonitorService.stopMonitoring).toHaveBeenCalled();
    expect(session.getPhase()).toBe('failed');
    expect(session.getLastError()).toBe('endpoint blocked');
  });

  it('persists the auto-switch toggle', () => {
    const { session, deps } = createSession();
    const policyChanged = vi.fn();
    session.on('policy-changed', policyChanged);

    session.setAutoSwitchingEnabled(false);

    expect(session.getAutoSwitchingEnabled()).toBe(false);
    expect(deps.configService.setAutoSwitchingEnabled).toHaveBeenCalledWith(
      false,
    );
    expect(policyChanged).toHaveBeenCalledTimes(1);
  });

  it('restores a turned-off auto-switch after a restart and does not switch', async () => {
    const next = makeServer({ uuid: 'server-2', security: 'tls' });
    const { session, server, stop, switchRuntime } = createSession({
      configService: {
        getServers: vi.fn(() => [server, next]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
        getAutoSwitchingEnabled: vi.fn(() => false),
      },
    });

    expect(session.getAutoSwitchingEnabled()).toBe(false);

    await session.connect(server.uuid);
    await session.handleHealthFailure({
      server,
      reason: 'endpoint blocked',
      blocking: true,
    });

    expect(switchRuntime).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalled();
    expect(session.getPhase()).toBe('failed');
  });

  it('lets connect replace an in-flight switch without an illegal transition', async () => {
    const next = makeServer({ uuid: 'server-2', security: 'tls' });
    const start = vi.fn(async () => undefined);
    const switchRuntime = vi.fn(
      (_spec: unknown, signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          const onAbort = () => {
            reject(new ConnectionOperationAbortedError());
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }),
    );
    const { session, server } = createSession({
      configService: {
        getServers: vi.fn(() => [server, next]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
      runtime: {
        start,
        stop: vi.fn(async () => undefined),
        switch: switchRuntime,
        status: vi.fn(() => ({ xrayRunning: false })),
      },
    });

    await session.connect(server.uuid);
    start.mockClear();
    const switching = session.switchToServer(next);
    await Promise.resolve();
    expect(session.getPhase()).toBe('switching');

    const reconnecting = session.connect(server.uuid);
    await expect(switching).rejects.toBeInstanceOf(
      ConnectionOperationAbortedError,
    );
    await reconnecting;

    expect(session.getPhase()).toBe('connected');
    expect(start).toHaveBeenCalled();
  });

  it('does not treat a later disconnect as a connect failure', async () => {
    let releaseStart: (() => void) | undefined;
    const start = vi.fn(
      (_spec: unknown, signal: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            reject(new ConnectionOperationAbortedError());
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
          releaseStart = () => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          };
        }),
    );
    const stop = vi.fn(async () => undefined);
    const { session, server } = createSession({
      runtime: {
        start,
        stop,
        switch: vi.fn(async () => undefined),
        status: vi.fn(() => ({ xrayRunning: false })),
      },
    });

    const first = session.connect(server.uuid);
    await Promise.resolve();
    const disconnecting = session.disconnect();
    await expect(first).rejects.toBeInstanceOf(ConnectionOperationAbortedError);
    await disconnecting;

    expect(stop).toHaveBeenCalledTimes(1);
    expect(session.getPhase()).toBe('idle');
    releaseStart?.();
  });

  it('marks a real connect failure as failed without a second teardown', async () => {
    const start = vi.fn(async () => {
      throw new Error('spawn failed');
    });
    const stop = vi.fn(async () => undefined);
    const { session, server } = createSession({
      runtime: {
        start,
        stop,
        switch: vi.fn(async () => undefined),
        status: vi.fn(() => ({ xrayRunning: false })),
      },
    });

    await expect(session.connect(server.uuid)).rejects.toThrow('spawn failed');
    expect(stop).not.toHaveBeenCalled();
    expect(session.getPhase()).toBe('failed');
    expect(session.getLastError()).toBe('spawn failed');
  });

  it('lets a later connect recover from a failed config generation', async () => {
    const start = vi.fn(async () => {
      throw new Error(
        'VLESS requires TLS/REALITY (or VLESS Encryption) for public server addresses',
      );
    });
    const stop = vi.fn(async () => undefined);
    const good = makeServer({ uuid: 'good', security: 'tls' });
    const bad = makeServer({
      uuid: 'bad',
      security: 'none',
      address: '1.2.3.4',
    });
    const { session } = createSession({
      runtime: {
        start,
        stop,
        switch: vi.fn(async () => undefined),
        status: vi.fn(() => ({ xrayRunning: false })),
      },
      configService: {
        getServers: vi.fn(() => [bad, good]),
        getConnectionMode: vi.fn((): ConnectionMode => 'proxy'),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        clearPendingTunReconnect: vi.fn(),
      },
    });

    await expect(session.connect(bad.uuid)).rejects.toThrow(/TLS\/REALITY/);
    expect(session.getPhase()).toBe('failed');
    expect(stop).not.toHaveBeenCalled();

    start.mockImplementation(async () => undefined);
    await session.connect(good.uuid);

    expect(session.getPhase()).toBe('connected');
    expect(session.getConnectionState()).toEqual({
      type: 'connected',
      serverId: good.uuid,
      mode: 'proxy',
    });
  });

  it('lets a queued disconnect own the stack after a failed connect', async () => {
    const start = vi.fn(async () => {
      throw new Error('spawn failed');
    });
    const stop = vi.fn(async () => undefined);
    const { session, server } = createSession({
      runtime: {
        start,
        stop,
        switch: vi.fn(async () => undefined),
        status: vi.fn(() => ({ xrayRunning: false })),
      },
    });

    const first = session.connect(server.uuid);
    const disconnecting = session.disconnect();
    await expect(first).rejects.toThrow('spawn failed');
    await disconnecting;

    expect(stop).toHaveBeenCalledTimes(1);
    expect(session.getPhase()).toBe('idle');
  });

  it('runtime death while connected is a session health decision', async () => {
    const policy = {
      onHealthFailure: vi.fn(() => ({ action: 'disconnect' as const })),
    };
    const { session, server, deps, stop } = createSession({ policy });

    await session.connect(server.uuid);
    await session.handleRuntimeFailure('xray died', {
      localProxyReachable: false,
    });

    expect(deps.connectionMonitorService.noteFailure).toHaveBeenCalledWith(
      'xray died',
      { localProxyReachable: false },
    );
    expect(policy.onHealthFailure).toHaveBeenCalled();
    expect(stop).toHaveBeenCalled();
    expect(session.getPhase()).toBe('failed');
    expect(session.getLastError()).toBe('xray died');
  });

  it('remaps the live session id when catalog identity rotates', async () => {
    const previous = makeServer({
      uuid: 'old-id',
      name: 'Frankfurt',
      address: '1.2.3.4',
    });
    const rotated = makeServer({
      uuid: 'new-id',
      name: 'Frankfurt',
      address: '1.2.3.4',
    });
    const { session } = createSession({
      serverRepository: {
        get: (id: string) =>
          [previous, rotated].find((server) => server.uuid === id),
        list: () => [previous],
        saveAll: vi.fn(),
      },
    });

    await session.connect(previous.uuid);
    const remapped = session.reconcileActiveServer([rotated], [previous]);

    expect(remapped).toBe('new-id');
    expect(session.getConnectionState()).toEqual({
      type: 'connected',
      serverId: 'new-id',
      mode: 'proxy',
    });
  });

  it('does not remap a live session onto a CDN sibling that only shares host:port', async () => {
    const previous = makeServer({
      uuid: 'old-id',
      address: '1.2.3.4',
      sni: 'a.example',
    });
    const sibling = makeServer({
      uuid: 'new-id',
      address: '1.2.3.4',
      sni: 'b.example',
    });
    const { session } = createSession({
      serverRepository: {
        get: (id: string) =>
          [previous, sibling].find((server) => server.uuid === id),
        list: () => [previous],
        saveAll: vi.fn(),
      },
    });

    await session.connect(previous.uuid);
    const remapped = session.reconcileActiveServer([sibling], [previous]);

    expect(remapped).toBe('old-id');
    expect(session.getConnectionState()).toEqual({
      type: 'connected',
      serverId: 'old-id',
      mode: 'proxy',
    });
  });

  it('treats busy as in-flight session state only', async () => {
    const { session, server } = createSession();
    expect(session.isBusy()).toBe(false);
    await session.connect(server.uuid);
    expect(session.isBusy()).toBe(false);
    expect(session.getPhase()).toBe('connected');
  });

  it('consumes pending TUN relaunch from the session, not bootstrap', async () => {
    const consumePendingTunReconnect = vi.fn(() => 'server-1');
    const { session, server, start } = createSession({
      configService: {
        getServers: vi.fn(() => [server]),
        getConnectionMode: vi.fn((): ConnectionMode => 'tun'),
        getSelectedServerId: vi.fn(() => server.uuid),
        setSelectedServerId: vi.fn(),
        setPendingTunReconnect: vi.fn(),
        consumePendingTunReconnect,
        peekPendingTunReconnect: vi.fn(() => server.uuid),
        clearPendingTunReconnect: vi.fn(),
      },
    });

    await expect(session.resumePendingTunAfterRelaunch()).resolves.toBe(true);
    expect(consumePendingTunReconnect).toHaveBeenCalled();
    expect(start).toHaveBeenCalled();
    expect(session.getPhase()).toBe('connected');
  });
});

describe('session state projection', () => {
  it('maps ConnectionState onto SessionPhase', () => {
    const cases: Array<[ConnectionState, string]> = [
      [{ type: 'disconnected' }, 'idle'],
      [
        { type: 'starting', serverId: 'a', mode: 'proxy', generation: 1 },
        'connecting',
      ],
      [{ type: 'connected', serverId: 'a', mode: 'tun' }, 'connected'],
      [
        {
          type: 'switching',
          from: 'a',
          to: 'b',
          mode: 'proxy',
          generation: 2,
        },
        'switching',
      ],
      [{ type: 'stopping', generation: 3, outcome: 'idle' }, 'disconnecting'],
      [{ type: 'failed', reason: { message: 'boom' } }, 'failed'],
    ];

    for (const [state, phase] of cases) {
      expect(connectionStateToSessionPhase(state)).toBe(phase);
    }
  });

  it('exposes lastError only from failed or a failing stop', () => {
    expect(lastErrorFromState({ type: 'disconnected' })).toBeNull();
    expect(
      lastErrorFromState({ type: 'failed', reason: { message: 'boom' } }),
    ).toBe('boom');
    expect(
      lastErrorFromState({
        type: 'stopping',
        generation: 1,
        outcome: 'failed',
        reason: { message: 'dead' },
      }),
    ).toBe('dead');
    expect(
      lastErrorFromState({
        type: 'stopping',
        generation: 1,
        outcome: 'idle',
      }),
    ).toBeNull();
  });

  it('treats only in-flight operations as busy and targets the destination id', () => {
    expect(isConnectionStateInFlight({ type: 'disconnected' })).toBe(false);
    expect(
      isConnectionStateInFlight({
        type: 'connected',
        serverId: 'a',
        mode: 'proxy',
      }),
    ).toBe(false);
    expect(
      isConnectionStateInFlight({
        type: 'starting',
        serverId: 'a',
        mode: 'proxy',
        generation: 1,
      }),
    ).toBe(true);
    expect(
      activeServerIdFromState({
        type: 'switching',
        from: 'a',
        to: 'b',
        mode: 'proxy',
        generation: 1,
      }),
    ).toBe('b');
  });

  it('treats failed as selectable and idle, but not in-flight', () => {
    expect(isSessionPhaseSelectable('idle')).toBe(true);
    expect(isSessionPhaseSelectable('failed')).toBe(true);
    expect(isSessionPhaseSelectable('connecting')).toBe(false);
    expect(isSessionPhaseSelectable('connected')).toBe(false);
    expect(isSessionPhaseSelectable('switching')).toBe(false);
    expect(isSessionPhaseSelectable('disconnecting')).toBe(false);
    expect(isSessionPhaseCancellable('switching')).toBe(true);
    expect(isSessionPhaseCancellable('connecting')).toBe(true);
    expect(isSessionPhaseCancellable('disconnecting')).toBe(false);
    expect(isSessionPhaseCancellable('connected')).toBe(false);
    expect(isSessionPhaseInFlight('failed')).toBe(false);
    expect(isSessionPhaseInFlight('idle')).toBe(false);
  });
});

describe('health policy', () => {
  const policy = createAutoSwitchPolicy();

  it('ignores non-blocking probe noise', () => {
    const server = makeServer({ uuid: 'a' });
    expect(
      policy.onHealthFailure({
        server,
        reason: 'slow',
        blocking: false,
        autoSwitchEnabled: true,
        servers: [server, makeServer({ uuid: 'b', security: 'tls' })],
        blockedServerIds: new Set(),
      }),
    ).toEqual({ action: 'none' });
  });

  it('disconnects when auto-switch is disabled or every alternative is blocked', () => {
    const current = makeServer({ uuid: 'a', security: 'tls' });
    const other = makeServer({ uuid: 'b', security: 'tls' });
    expect(
      policy.onHealthFailure({
        server: current,
        reason: 'blocked',
        blocking: true,
        autoSwitchEnabled: false,
        servers: [current, other],
        blockedServerIds: new Set(),
      }),
    ).toEqual({ action: 'disconnect' });
    expect(
      policy.onHealthFailure({
        server: current,
        reason: 'blocked',
        blocking: true,
        autoSwitchEnabled: true,
        servers: [current, other],
        blockedServerIds: new Set(['a', 'b']),
      }),
    ).toEqual({ action: 'disconnect' });
  });

  it('switches to ranked candidates when auto-switch is enabled', () => {
    const current = makeServer({ uuid: 'a', ping: 200, security: 'tls' });
    const next = makeServer({ uuid: 'b', ping: 20, security: 'tls' });
    expect(
      policy.onHealthFailure({
        server: current,
        reason: 'blocked',
        blocking: true,
        autoSwitchEnabled: true,
        servers: [current, next],
        blockedServerIds: new Set(),
      }),
    ).toEqual({ action: 'switch', candidates: [next] });
  });

  it('skips Xray-incompatible public outbounds when ranking auto-switch candidates', () => {
    const current = makeServer({ uuid: 'a', ping: 200, security: 'tls' });
    const insecure = makeServer({
      uuid: 'insecure',
      ping: 1,
      security: 'none',
      address: '8.8.8.8',
    });
    const next = makeServer({ uuid: 'b', ping: 40, security: 'reality' });
    expect(
      policy.onHealthFailure({
        server: current,
        reason: 'blocked',
        blocking: true,
        autoSwitchEnabled: true,
        servers: [current, insecure, next],
        blockedServerIds: new Set(),
      }),
    ).toEqual({ action: 'switch', candidates: [next] });
  });

  it('disconnects when every alternative is Xray-incompatible', () => {
    const current = makeServer({ uuid: 'a', security: 'tls' });
    const insecure = makeServer({
      uuid: 'insecure',
      security: 'none',
      address: '1.2.3.4',
    });
    expect(
      policy.onHealthFailure({
        server: current,
        reason: 'blocked',
        blocking: true,
        autoSwitchEnabled: true,
        servers: [current, insecure],
        blockedServerIds: new Set(),
      }),
    ).toEqual({ action: 'disconnect' });
  });

  it('session owns the blocked ledger and auto-switch toggle', () => {
    const ledger = new SessionPolicyState();
    ledger.setAutoSwitchingEnabled(false);
    ledger.markBlocked('server-1', 1_000);
    expect(ledger.getAutoSwitchingEnabled()).toBe(false);
    expect(ledger.getBlockedServerIds(1_000)).toEqual(['server-1']);
    expect(ledger.getBlockedServerIds(1_000 + 10 * 60 * 1000)).toEqual([]);
    ledger.clearBlocked();
    expect(ledger.getBlockedServerIds(1_000)).toEqual([]);
  });
});
