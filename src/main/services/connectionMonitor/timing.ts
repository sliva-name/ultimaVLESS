/**
 * Connection health monitor timing. Tunable without touching probe logic.
 *
 * Tunnel auto-switch timeline (worst case, every probe times out): a failing
 * tick takes attempts × timeout ≈ 12s and ticks start 15s apart, so the
 * second failure lands ~27s after the first failing tick began. Then
 * autoSwitchDelay and one more probe of the current server (up to ~10s with
 * the host check) before the switch starts.
 */
export const CONNECTION_MONITOR_TIMING = {
  /** Periodic health tick while connected. */
  healthCheckIntervalMs: 15_000,
  /** First tick after connect (lets Xray listeners settle). */
  healthCheckInitialDelayMs: 5_000,
  /**
   * Consecutive failed HTTP tunnel probes before treating the server as
   * blocked and scheduling auto-switch.
   */
  tunnelProbeStreakBeforeAction: 2,
  /** Consecutive local proxy probe failures before surfacing to the user. */
  localProxyStreakBeforeNotify: 2,
  /** Delay after a blocking error before ConnectionManager auto-switch. */
  autoSwitchDelayMs: 2_000,
  /** First retry follows the recheck. Subsequent waits are cancellable. */
  reconnectDelaysMs: [0, 5_000, 15_000, 30_000, 60_000],
  reconnectOfflinePollMs: 5_000,
  /**
   * Tunnel probe attempts in the last look at the current server, after
   * autoSwitchDelay: a stall that has already cleared calls the switch off.
   */
  preSwitchRecheckAttempts: 1,
  /**
   * Wall-clock budget for one auto-switch run. Without this, up to 30
   * candidates each paying Xray restart + validation can leave the UI
   * stuck in "switching" for minutes.
   */
  autoSwitchBudgetMs: 45_000,
  /** Faster tunnel probe during background health checks (not post-switch validation). */
  healthTunnelProbeTimeoutMs: 6_000,
  healthTunnelProbeAttempts: 2,
  healthTunnelProbeGapMs: 200,
} as const;
