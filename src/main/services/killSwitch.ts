import { WindowsKillSwitch } from './WindowsKillSwitch';
import { createLinuxKillSwitch } from './LinuxKillSwitch';
import { macVpn } from './macVpn';

export const desktopKillSwitch =
  process.platform === 'win32'
    ? new WindowsKillSwitch()
    : process.platform === 'linux'
      ? createLinuxKillSwitch()
      : macVpn?.guard;
