import { WindowsKillSwitch } from './WindowsKillSwitch';
import { createLinuxKillSwitch } from './LinuxKillSwitch';

export const desktopKillSwitch =
  process.platform === 'win32'
    ? new WindowsKillSwitch()
    : process.platform === 'linux'
      ? createLinuxKillSwitch()
      : undefined;
