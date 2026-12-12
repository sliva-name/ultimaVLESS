export interface PlatformTunAdapter {
  isSupported(): boolean;
  getUnsupportedReason(): string | null;
  getRouteMode(): string | null;
  getDegradedReason(): string | null;
}

export function createPlatformTunAdapter(
  platform: NodeJS.Platform,
): PlatformTunAdapter {
  return {
    isSupported: () => platform === 'win32' || platform === 'linux',
    getUnsupportedReason: () => {
      if (platform === 'win32' || platform === 'linux') return null;
      if (platform === 'darwin') {
        return 'This version of UltimaVLESS supports only proxy mode on macOS. TUN and Kill Switch are unavailable.';
      }
      return 'TUN mode is not supported on this operating system.';
    },
    getRouteMode: () => {
      if (platform === 'win32') return 'windows-xray-auto-route';
      if (platform === 'linux') return 'linux-xray-auto-route';
      return null;
    },
    getDegradedReason: () => {
      if (platform === 'linux') {
        return 'Linux TUN routing currently relies on Xray auto-route behavior rather than explicit OS-level route teardown.';
      }
      return null;
    },
  };
}
