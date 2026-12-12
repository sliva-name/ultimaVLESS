import fs from 'node:fs';
import os from 'node:os';
import { runProcessWithOutput } from '../platform/commandRunner';
import { TUN_INTERFACE_NAME } from './constants';

// Xray installs /1 routes. The host's original default route still identifies
// the uplink, even with Docker bridges and an active TUN in the address list.
export async function hasLinuxUplink(
  interfaces = os.networkInterfaces(),
  run = runProcessWithOutput,
): Promise<boolean> {
  const ip = fs.existsSync('/usr/sbin/ip') ? '/usr/sbin/ip' : '/usr/bin/ip';
  for (const family of ['IPv4', 'IPv6'] as const) {
    try {
      const { code, stdout } = await run(
        ip,
        ['-j', family === 'IPv4' ? '-4' : '-6', 'route', 'show', 'default'],
        { timeoutMs: 1500 },
      );
      if (code !== 0) continue;
      const routes: { dev?: string; flags?: string[]; dst?: string }[] =
        JSON.parse(stdout);
      if (
        routes.some(
          ({ dev, flags, dst }) =>
            dst === 'default' &&
            dev &&
            dev !== TUN_INTERFACE_NAME &&
            !flags?.includes('linkdown') &&
            !flags?.includes('dead') &&
            interfaces[dev]?.some(
              (a) =>
                a.family === family &&
                !a.internal &&
                !a.address.startsWith('169.254.') &&
                !/^fe[89ab]/i.test(a.address),
            ),
        )
      )
        return true;
    } catch {
      // Try the other family. A missing route defers switching.
    }
  }
  return false;
}
