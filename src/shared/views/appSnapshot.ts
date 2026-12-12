import type { ConnectionMode, Subscription } from '@/shared/types';
import type { TrafficSnapshot } from './traffic';
import type { TunConflictCheck } from './tunEnvironment';
import type { SafeServerConfig } from '@/shared/serverView';
import type {
  AppRecoveryStatus,
  ConnectionHealthState,
  XrayHealthStatus,
} from './monitorStatus';

export type { SafeServerConfig } from '@/shared/serverView';

/** Single UI session phase — owned by ConnectionManager. */
export type SessionPhase =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'switching'
  | 'disconnecting'
  | 'failed';

export function isSessionPhaseInFlight(phase: SessionPhase): boolean {
  return (
    phase === 'connecting' || phase === 'disconnecting' || phase === 'switching'
  );
}

/** Connect/switch can still be cancelled by disconnect; disconnecting cannot. */
export function isSessionPhaseCancellable(phase: SessionPhase): boolean {
  return phase === 'connecting' || phase === 'switching';
}

/** Server list picks are allowed while idle or after a failed connect. */
export function isSessionPhaseSelectable(phase: SessionPhase): boolean {
  return phase === 'idle' || phase === 'failed';
}

export interface AppSessionSnapshot {
  /** Recovery means an earlier attempt may have left machine-wide filters. */
  killSwitch?: 'active' | 'recovery';
  phase: SessionPhase;
  activeServerId: string | null;
  lastError: string | null;
  blockedServerIds: string[];
}

export interface AppHealthSnapshot {
  lastHealthState: ConnectionHealthState;
  lastHealthFailureReason: string | null;
  lastHealthCheckAt: number | null;
  localProxyReachable: boolean | null;
}

export interface AppSnapshot {
  servers: SafeServerConfig[];
  subscriptions: Subscription[];
  selectedServerId: string | null;
  connectionMode: ConnectionMode;
  session: AppSessionSnapshot;
  health: AppHealthSnapshot;
  process: XrayHealthStatus;
  recovery: AppRecoveryStatus;
  autoSwitchingEnabled: boolean;
  traffic: TrafficSnapshot | null;
  /** A foreground ping-all pass (user or unattended) is probing right now. */
  pingRefreshInProgress: boolean;
  /** Windows: other VPN/proxy software found around the last TUN connect. */
  tunConflicts: TunConflictCheck | null;
}

/** Narrow runtime tick — traffic/process only, no catalog. */
export interface AppSnapshotRuntimePatch {
  traffic: TrafficSnapshot | null;
  process: XrayHealthStatus;
}
