import type { DeviceTestProfile } from '@/shared/deviceTestProfile';
import type { ConnectionMode, VlessConfig } from '@/shared/types';
import type {
  AddSubscriptionPayload,
  AddSubscriptionResult,
  ConnectResult,
  DisconnectResult,
  ImportMobileWhiteListResult,
  PingResult,
  RefreshSubscriptionsResult,
  SaveManualLinksResult,
  UpdateSubscriptionPayload,
} from '@/shared/ipc/payloads';
import type {
  AppSnapshot,
  AppSnapshotRuntimePatch,
} from '@/shared/views/appSnapshot';
import type {
  ConnectionMonitorEvent,
  TunCapabilityStatus,
} from '@/shared/views/monitorStatus';
import type { UpdateStatus } from '@/shared/views/update';
import type {
  ServerChainView,
  ServerDetails,
} from '@/shared/views/serverDetails';
import type {
  CloseConflictingAppResult,
  ConflictingAppsScan,
  NetworkAdapterList,
} from '@/shared/views/tunEnvironment';
import type { PerformanceSettings } from '@/shared/types';
import type { AppOption } from '@/shared/appRouting';
import type { UiLanguage } from '@/shared/constants';

export type WindowTheme = 'dark' | 'light';

export interface IElectronAPI {
  connect: (serverId: string) => Promise<ConnectResult>;
  disconnect: () => Promise<DisconnectResult>;

  addSubscription: (
    payload: AddSubscriptionPayload,
  ) => Promise<AddSubscriptionResult & { subscriptionId: string }>;
  updateSubscription: (payload: UpdateSubscriptionPayload) => Promise<boolean>;
  deleteSubscription: (id: string) => Promise<boolean>;
  refreshSubscriptions: () => Promise<RefreshSubscriptionsResult>;

  getManualLinks: () => Promise<string>;
  saveManualLinks: (manualLinks: string) => Promise<SaveManualLinksResult>;

  onAppSnapshotChanged: (
    callback: (snapshot: AppSnapshot) => void,
  ) => () => void;
  onAppSnapshotPatch: (
    callback: (patch: AppSnapshotRuntimePatch) => void,
  ) => () => void;
  onConnectionMonitorEvent: (
    callback: (event: ConnectionMonitorEvent) => void,
  ) => () => void;
  onUpdateStatus: (callback: (status: UpdateStatus) => void) => () => void;

  setAutoSwitching: (enabled: boolean) => Promise<boolean>;
  clearBlockedServers: () => Promise<boolean>;
  getAppSnapshot: () => Promise<AppSnapshot>;
  setSelectedServerId: (serverId: string | null) => Promise<boolean>;
  /** One server's parameters and link, credentials included; null if gone. */
  getServerDetails: (serverId: string) => Promise<ServerDetails | null>;
  /** Sets the server `serverId` is reached through; null: directly. */
  setServerVia: (
    serverId: string,
    viaId: string | null,
  ) => Promise<ServerChainView>;
  getConnectionMode: () => Promise<ConnectionMode>;
  setConnectionMode: (mode: ConnectionMode) => Promise<boolean>;
  getTunCapabilityStatus: () => Promise<TunCapabilityStatus>;
  listNetworkAdapters: () => Promise<NetworkAdapterList>;
  scanConflictingApps: () => Promise<ConflictingAppsScan>;
  closeConflictingApp: (appId: string) => Promise<CloseConflictingAppResult>;
  getLogs: () => Promise<string>;
  createDeviceTestProfile: () => Promise<DeviceTestProfile>;
  openLogFolder: () => Promise<boolean>;
  openExternalUrl: (url: string) => Promise<boolean>;
  importMobileWhiteListSubscription: () => Promise<ImportMobileWhiteListResult>;
  getAppVersion: () => Promise<string>;
  pingServer: (server: VlessConfig) => Promise<PingResult>;
  pingAllServers: (
    force?: boolean,
    serverIds?: string[],
  ) => Promise<PingResult[]>;
  stopPingAllServers: () => Promise<boolean>;
  getPerformanceSettings: () => Promise<PerformanceSettings>;
  setPerformanceSettings: (settings: PerformanceSettings) => Promise<boolean>;
  /** Opens a file picker; resolves to the chosen executables, `[]` if cancelled. */
  pickApplications: () => Promise<AppOption[]>;
  /** Running programs with icons (Windows; `[]` elsewhere). */
  listRunningApps: () => Promise<AppOption[]>;

  getUiLanguage: () => Promise<UiLanguage>;
  setUiLanguage: (language: UiLanguage) => Promise<boolean>;
  /** Recolors the native window buttons to match the renderer's theme. */
  setWindowTheme: (theme: WindowTheme) => Promise<boolean>;

  getUpdateStatus: () => Promise<UpdateStatus>;
  checkForUpdates: () => Promise<UpdateStatus>;
  installUpdate: () => Promise<boolean>;
}
