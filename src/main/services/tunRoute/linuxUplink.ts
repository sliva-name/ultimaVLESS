import fs from 'node:fs';
import os from 'node:os';
import { runProcessWithOutput } from '../platform/commandRunner';
import { TUN_INTERFACE_NAME } from './constants';

interface NextHop {
  dev?: string;
  flags?: string[];
}
interface Route extends NextHop {
  dst?: string;
  nexthops?: NextHop[];
}

function usable({ flags }: NextHop) {
  return !flags?.includes('linkdown') && !flags?.includes('dead');
}

// Xray installs /1 routes. Look for an independent default route, including
// ECMP routes where only the individual next hops carry a device.
export async function hasLinuxUplink(
  interfaces = os.networkInterfaces(),
  run = runProcessWithOutput,
): Promise<boolean> {
  const ip =
    ['/usr/sbin/ip', '/usr/bin/ip', '/sbin/ip', '/bin/ip'].find((path) =>
      fs.existsSync(path),
    ) ?? '/usr/bin/ip';
  for (const family of ['IPv4', 'IPv6'] as const) {
    try {
      const { code, stdout } = await run(
        ip,
        ['-j', family === 'IPv4' ? '-4' : '-6', 'route', 'show', 'default'],
        { timeoutMs: 1500 },
      );
      if (code !== 0) continue;
      const routes: Route[] = JSON.parse(stdout);
      if (
        routes.some((route) => {
          if (route.dst !== 'default' || !usable(route)) return false;
          const hops = route.nexthops?.length ? route.nexthops : [route];
          return hops.some((hop) => {
            const dev = hop.dev;
            return (
              dev &&
              dev !== TUN_INTERFACE_NAME &&
              usable(hop) &&
              interfaces[dev]?.some(
                (a) =>
                  a.family === family &&
                  !a.internal &&
                  !a.address.startsWith('169.254.') &&
                  !/^fe[89ab]/i.test(a.address),
              )
            );
          });
        })
      )
        return true;
    } catch {
      // Try the other family. A missing route defers switching.
    }
  }
  return false;
}
