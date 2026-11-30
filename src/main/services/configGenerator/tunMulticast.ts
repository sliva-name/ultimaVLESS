import type { XrayConfig } from '@/shared/xray-types';

type Node = Record<string, unknown>;

function asNode(value: unknown): Node | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Node)
    : undefined;
}

/** Multicast and broadcast: they never leave the local link. */
export const LOCAL_LINK_ONLY_IPS = [
  '224.0.0.0/4',
  '255.255.255.255/32',
  'ff00::/8',
];

/**
 * `delay: 0` ends the flow at once; without it Xray holds a blocked flow for
 * 30–90 s, as the `block` outbound does too.
 */
const DROP_LOCAL_LINK_ONLY = {
  action: 'block',
  ip: LOCAL_LINK_ONLY_IPS,
  delay: 0,
  logLevel: 'none',
};

function isDropRule(rule: unknown): boolean {
  const node = asNode(rule);
  return (
    node?.action === 'block' &&
    Array.isArray(node.ip) &&
    node.ip.length === LOCAL_LINK_ONLY_IPS.length &&
    LOCAL_LINK_ONLY_IPS.every((ip) => (node.ip as unknown[]).includes(ip))
  );
}

/**
 * TUN mode: `direct` refuses multicast and broadcast and ends such a flow at
 * once, whichever rule sent it there (`geoip:private`, a direct app, an
 * exclusion).
 *
 * Windows puts its LLMNR and mDNS name queries (and SSDP) on every interface,
 * the TUN included. Xray's TUN routes a UDP flow by its first packet, keys it
 * by the source port alone, and keeps it for minutes after the socket is gone:
 * the next program Windows gives that port sent all of its UDP (DNS, QUIC)
 * through that flow, straight out of the real connection. Ending the flow at
 * once leaves nothing behind. LAN discovery is unaffected: Windows sends those
 * queries out the real adapter as well.
 *
 * `finalRules` is Xray v26.11.9's name; later versions call it `firewall`.
 * @see https://xtls.github.io/config/outbounds/freedom.html
 */
export function dropTunMulticast(cfg: XrayConfig): void {
  const direct = cfg.outbounds?.find(
    (outbound) => outbound?.tag === 'direct' && outbound.protocol === 'freedom',
  );
  if (!direct) return;
  // Not the final outbound then: Xray ignores its finalRules.
  if (asNode(asNode(direct.streamSettings)?.sockopt)?.dialerProxy) return;

  const settings = asNode(direct.settings) ?? {};
  const kept = Array.isArray(settings.finalRules)
    ? settings.finalRules.filter((rule) => !isDropRule(rule))
    : [];
  settings.finalRules = [
    { ...DROP_LOCAL_LINK_ONLY, ip: [...LOCAL_LINK_ONLY_IPS] },
    ...kept,
  ];
  direct.settings = settings;
}
