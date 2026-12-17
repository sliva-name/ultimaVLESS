import { macVpn } from '../macVpn';

export interface PlatformTunAdapter {
  isSupported(): boolean;
  getUnsupportedReason(): string | null;
  getRouteMode(): string | null;
  getDegradedReason(): string | null;
}

export function createPlatformTunAdapter(
  platform: NodeJS.Platform,
  hasMacProvider = !!macVpn,
): PlatformTunAdapter {
  const supported =
    platform === 'win32' ||
    platform === 'linux' ||
    (platform === 'darwin' && hasMacProvider);
  return {
    isSupported: () => supported,
    getUnsupportedReason: () => {
      if (supported) return null;
      if (platform === 'darwin') {
        return 'TUN and Kill Switch require macOS 13 or later and the signed Network Extension build.';
      }
      return 'TUN mode is not supported on this operating system.';
    },
    getRouteMode: () => {
      if (platform === 'win32') return 'windows-xray-auto-route';
      if (platform === 'linux') return 'linux-xray-auto-route';
      if (platform === 'darwin' && hasMacProvider)
        return 'macos-network-extension';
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
