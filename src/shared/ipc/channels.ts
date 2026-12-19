export const IPC_INVOKE_CHANNELS = {
  connect: 'connect',
  disconnect: 'disconnect',
  getLogs: 'get-logs',
  createDeviceTestProfile: 'create-device-test-profile',
  openLogFolder: 'open-log-folder',
  openExternalUrl: 'open-external-url',
  importMobileWhiteListSubscription: 'import-mobile-white-list-subscription',
  addSubscription: 'add-subscription',
  updateSubscription: 'update-subscription',
  deleteSubscription: 'delete-subscription',
  refreshSubscriptions: 'refresh-subscriptions',
  getManualLinks: 'get-manual-links',
  saveManualLinks: 'save-manual-links',
  getAppSnapshot: 'get-app-snapshot',
  setSelectedServerId: 'set-selected-server-id',
  getServerDetails: 'get-server-details',
  setServerVia: 'set-server-via',
  getConnectionMode: 'get-connection-mode',
  setConnectionMode: 'set-connection-mode',
  getAppVersion: 'get-app-version',
  pingServer: 'ping-server',
  pingAllServers: 'ping-all-servers',
  stopPingAllServers: 'stop-ping-all-servers',
  getTunCapabilityStatus: 'get-tun-capability-status',
  listNetworkAdapters: 'list-network-adapters',
  scanConflictingApps: 'scan-conflicting-apps',
  closeConflictingApp: 'close-conflicting-app',
  setAutoSwitching: 'set-auto-switching',
  clearBlockedServers: 'clear-blocked-servers',
  getPerformanceSettings: 'get-performance-settings',
  setPerformanceSettings: 'set-performance-settings',
  pickApplications: 'pick-applications',
  listRunningApps: 'list-running-apps',
  getUiLanguage: 'get-ui-language',
  setUiLanguage: 'set-ui-language',
  setWindowTheme: 'set-window-theme',
  getUpdateStatus: 'get-update-status',
  checkForUpdates: 'check-for-updates',
  installUpdate: 'install-update',
} as const;

export const IPC_EVENT_CHANNELS = {
  appSnapshotChanged: 'app-snapshot-changed',
  appSnapshotPatch: 'app-snapshot-patch',
  connectionMonitorEvent: 'connection-monitor-event',
  updateStatus: 'update-status',
} as const;

export type IpcInvokeChannel =
  (typeof IPC_INVOKE_CHANNELS)[keyof typeof IPC_INVOKE_CHANNELS];
export type IpcEventChannel =
  (typeof IPC_EVENT_CHANNELS)[keyof typeof IPC_EVENT_CHANNELS];
