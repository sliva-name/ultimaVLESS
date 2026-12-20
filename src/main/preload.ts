import type { DeviceTestProfile } from '@/shared/deviceTestProfile';
import { contextBridge, ipcRenderer } from 'electron';
import { ConnectionMode, VlessConfig } from '@/shared/types';
import type { AppOption } from '@/shared/appRouting';
import type { UiLanguage } from '@/shared/constants';
import {
  AddSubscriptionPayload,
  AddSubscriptionResult,
  AppSnapshot,
  AppSnapshotRuntimePatch,
  CloseConflictingAppResult,
  ConflictingAppsScan,
  ConnectResult,
  ConnectionMonitorEvent,
  DisconnectResult,
  IPC_EVENT_CHANNELS,
  IPC_INVOKE_CHANNELS,
  ImportMobileWhiteListResult,
  NetworkAdapterList,
  PerformanceSettings,
  PingResult,
  RefreshSubscriptionsResult,
  SaveManualLinksResult,
  ServerChainView,
  ServerDetails,
  TunCapabilityStatus,
  UpdateStatus,
  UpdateSubscriptionPayload,
} from '@/shared/ipc';

function createListener<T>(channel: string) {
  return (callback: (data: T) => void): (() => void) => {
    const listener = (_: Electron.IpcRendererEvent, data: T) => callback(data);
    ipcRenderer.on(channel, listener);
    return () => {
      ipcRenderer.removeListener(channel, listener);
    };
  };
}

contextBridge.exposeInMainWorld('electronAPI', {
  connect: (serverId: string) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.connect,
      serverId,
    ) as Promise<ConnectResult>,
  disconnect: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.disconnect,
    ) as Promise<DisconnectResult>,

  // Subscriptions CRUD
  addSubscription: (payload: AddSubscriptionPayload) =>
    ipcRenderer.invoke(IPC_INVOKE_CHANNELS.addSubscription, payload) as Promise<
      AddSubscriptionResult & { subscriptionId: string }
    >,
  updateSubscription: (payload: UpdateSubscriptionPayload) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.updateSubscription,
      payload,
    ) as Promise<boolean>,
  deleteSubscription: (id: string) =>
    ipcRenderer.invoke(IPC_INVOKE_CHANNELS.deleteSubscription, {
      id,
    }) as Promise<boolean>,
  refreshSubscriptions: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.refreshSubscriptions,
    ) as Promise<RefreshSubscriptionsResult>,

  // Manual links
  getManualLinks: () =>
    ipcRenderer.invoke(IPC_INVOKE_CHANNELS.getManualLinks) as Promise<string>,
  saveManualLinks: (manualLinks: string) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.saveManualLinks,
      manualLinks,
    ) as Promise<SaveManualLinksResult>,

  // Events
  onAppSnapshotChanged: createListener<AppSnapshot>(
    IPC_EVENT_CHANNELS.appSnapshotChanged,
  ),
  onAppSnapshotPatch: createListener<AppSnapshotRuntimePatch>(
    IPC_EVENT_CHANNELS.appSnapshotPatch,
  ),
  onConnectionMonitorEvent: createListener<ConnectionMonitorEvent>(
    IPC_EVENT_CHANNELS.connectionMonitorEvent,
  ),
  onUpdateStatus: createListener<UpdateStatus>(IPC_EVENT_CHANNELS.updateStatus),

  setAutoSwitching: (enabled: boolean) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.setAutoSwitching,
      enabled,
    ) as Promise<boolean>,
  clearBlockedServers: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.clearBlockedServers,
    ) as Promise<boolean>,

  getAppSnapshot: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.getAppSnapshot,
    ) as Promise<AppSnapshot>,
  setSelectedServerId: (serverId: string | null) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.setSelectedServerId,
      serverId,
    ) as Promise<boolean>,
  getServerDetails: (serverId: string) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.getServerDetails,
      serverId,
    ) as Promise<ServerDetails | null>,
  setServerVia: (serverId: string, viaId: string | null) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.setServerVia,
      serverId,
      viaId,
    ) as Promise<ServerChainView>,
  getConnectionMode: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.getConnectionMode,
    ) as Promise<ConnectionMode>,
  setConnectionMode: (mode: ConnectionMode) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.setConnectionMode,
      mode,
    ) as Promise<boolean>,
  getTunCapabilityStatus: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.getTunCapabilityStatus,
    ) as Promise<TunCapabilityStatus>,
  listNetworkAdapters: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.listNetworkAdapters,
    ) as Promise<NetworkAdapterList>,
  scanConflictingApps: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.scanConflictingApps,
    ) as Promise<ConflictingAppsScan>,
  closeConflictingApp: (appId: string) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.closeConflictingApp,
      appId,
    ) as Promise<CloseConflictingAppResult>,
  createDeviceTestProfile: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.createDeviceTestProfile,
    ) as Promise<DeviceTestProfile>,
  getLogs: () =>
    ipcRenderer.invoke(IPC_INVOKE_CHANNELS.getLogs) as Promise<string>,
  openLogFolder: () =>
    ipcRenderer.invoke(IPC_INVOKE_CHANNELS.openLogFolder) as Promise<boolean>,
  openExternalUrl: (url: string) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.openExternalUrl,
      url,
    ) as Promise<boolean>,
  importMobileWhiteListSubscription: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.importMobileWhiteListSubscription,
    ) as Promise<ImportMobileWhiteListResult>,
  getAppVersion: () =>
    ipcRenderer.invoke(IPC_INVOKE_CHANNELS.getAppVersion) as Promise<string>,

  pingServer: (server: VlessConfig) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.pingServer,
      server,
    ) as Promise<PingResult>,
  pingAllServers: (force?: boolean, serverIds?: string[]) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.pingAllServers,
      force,
      serverIds,
    ) as Promise<PingResult[]>,
  stopPingAllServers: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.stopPingAllServers,
    ) as Promise<boolean>,

  getPerformanceSettings: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.getPerformanceSettings,
    ) as Promise<PerformanceSettings>,
  setPerformanceSettings: (settings: PerformanceSettings) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.setPerformanceSettings,
      settings,
    ) as Promise<boolean>,
  pickApplications: () =>
    ipcRenderer.invoke(IPC_INVOKE_CHANNELS.pickApplications) as Promise<
      AppOption[]
    >,
  listRunningApps: () =>
    ipcRenderer.invoke(IPC_INVOKE_CHANNELS.listRunningApps) as Promise<
      AppOption[]
    >,

  getUiLanguage: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.getUiLanguage,
    ) as Promise<UiLanguage>,
  setUiLanguage: (language: UiLanguage) =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.setUiLanguage,
      language,
    ) as Promise<boolean>,
  setWindowTheme: (theme: 'dark' | 'light') =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.setWindowTheme,
      theme,
    ) as Promise<boolean>,

  getUpdateStatus: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.getUpdateStatus,
    ) as Promise<UpdateStatus>,
  checkForUpdates: () =>
    ipcRenderer.invoke(
      IPC_INVOKE_CHANNELS.checkForUpdates,
    ) as Promise<UpdateStatus>,
  installUpdate: () =>
    ipcRenderer.invoke(IPC_INVOKE_CHANNELS.installUpdate) as Promise<boolean>,
});
