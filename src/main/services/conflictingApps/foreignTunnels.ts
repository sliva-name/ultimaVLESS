import { TUN_INTERFACE_NAME } from '@/main/services/tunRoute/constants';
import type { RoutePrintInterface } from '@/main/services/tunRoute/windowsNativeRouting';

/**
 * Another VPN's tunnel that has taken the IPv4 default route. That, not an
 * installed program or its idle service, is what fights UltimaVLESS's TUN:
 * Cloudflare WARP, AmneziaVPN or WireGuard keep their services running with
 * the VPN off, and Tailscale or ZeroTier keep an adapter up without ever
 * touching the default route.
 */
export interface ForeignTunnel {
  interfaceIndex: number;
  /** Adapter alias, when netsh shows it and it is readable. */
  name: string | null;
  /** Driver description from `route print`, when readable. */
  description: string | null;
}

type CapturePrefix = '0.0.0.0/0' | '0.0.0.0/1' | '128.0.0.0/1';

export interface NetshRouteTable {
  /** Routes that alone, or with their other half, take all IPv4 traffic. */
  captureRoutes: { prefix: CapturePrefix; interfaceIndex: number }[];
  /** Adapter aliases by interface index, read off on-link routes. */
  aliases: Map<number, string>;
}

// `netsh interface ipv4 show route`: Publish, Type, Met, Prefix, Idx and then
// a gateway or, for on-link routes, the adapter alias (which may contain
// spaces). Localized headers and Publish/Type words never matter.
const ROUTE_LINE = /\s(\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2})\s+(\d+)\s+(.+?)\s*$/;
const IPV4_ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const CAPTURE_PREFIXES: ReadonlySet<string> = new Set([
  '0.0.0.0/0',
  '0.0.0.0/1',
  '128.0.0.0/1',
]);

/** Text in the OEM code page arrives as U+FFFD; such names are not shown. */
function readable(text: string | null | undefined): string | null {
  const trimmed = text?.trim();
  if (!trimmed || trimmed.includes('�')) return null;
  return trimmed;
}

export function parseNetshRoutes(output: string): NetshRouteTable {
  const table: NetshRouteTable = { captureRoutes: [], aliases: new Map() };
  for (const line of output.split(/\r?\n/)) {
    const match = ROUTE_LINE.exec(line);
    if (!match) continue;
    const [, prefix, index, target] = match;
    const interfaceIndex = Number(index);
    if (!IPV4_ADDRESS.test(target) && !table.aliases.has(interfaceIndex)) {
      table.aliases.set(interfaceIndex, target);
    }
    if (CAPTURE_PREFIXES.has(prefix)) {
      table.captureRoutes.push({
        prefix: prefix as CapturePrefix,
        interfaceIndex,
      });
    }
  }
  return table;
}

function isOwnTun(alias: string | undefined): boolean {
  return (
    alias === TUN_INTERFACE_NAME ||
    (alias?.startsWith(`${TUN_INTERFACE_NAME} `) ?? false)
  );
}

/**
 * Adapters other than our own TUN that capture all IPv4 traffic: both halves
 * (`0.0.0.0/1` + `128.0.0.0/1`, which only VPNs install), or `0.0.0.0/0` on
 * an adapter `isTunnelAdapter` recognizes. A plain `0.0.0.0/0` elsewhere is
 * the uplink (Wi-Fi, Ethernet, a Hyper-V switch, PPPoE) and stays allowed.
 */
export function findForeignTunnels(input: {
  interfaces: readonly RoutePrintInterface[];
  routes: NetshRouteTable;
  isTunnelAdapter: (name: string, description: string) => boolean;
}): ForeignTunnel[] {
  const prefixesByIndex = new Map<number, Set<CapturePrefix>>();
  for (const route of input.routes.captureRoutes) {
    const prefixes = prefixesByIndex.get(route.interfaceIndex) ?? new Set();
    prefixes.add(route.prefix);
    prefixesByIndex.set(route.interfaceIndex, prefixes);
  }

  const tunnels: ForeignTunnel[] = [];
  for (const [interfaceIndex, prefixes] of prefixesByIndex) {
    const alias = input.routes.aliases.get(interfaceIndex);
    if (isOwnTun(alias)) continue;
    const name = readable(alias);
    const description = readable(
      input.interfaces.find((iface) => iface.index === interfaceIndex)
        ?.description,
    );
    const capturesByHalves =
      prefixes.has('0.0.0.0/1') && prefixes.has('128.0.0.0/1');
    const capturesAsTunnel =
      prefixes.has('0.0.0.0/0') &&
      input.isTunnelAdapter(name ?? '', description ?? '');
    if (capturesByHalves || capturesAsTunnel) {
      tunnels.push({ interfaceIndex, name, description });
    }
  }
  return tunnels.sort(
    (left, right) => left.interfaceIndex - right.interfaceIndex,
  );
}
