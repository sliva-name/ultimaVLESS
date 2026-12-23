import type { VlessConfig } from '@/shared/types';
import type { XrayConfig, XrayOutbound } from '@/shared/xray-types';
import { findRawProxyOutbound } from './proxyTag';

/** Tag of the first server's tunnel in a chained config. */
export const CHAIN_VIA_TAG = 'chain-via';

/**
 * Why a server cannot be reached through another one: WireGuard takes no
 * streamSettings (so no `dialerProxy`), a JSON config may already dial its
 * tunnel through an outbound of its own, and chains stay two servers long.
 */
export type ChainBlock = 'wireguard' | 'ownDialer' | 'usedAsVia';

type Node = Record<string, unknown>;

function asNode(value: unknown): Node | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Node)
    : undefined;
}

function dialerOf(outbound: unknown): string {
  const sockopt = asNode(asNode(asNode(outbound)?.streamSettings)?.sockopt);
  return typeof sockopt?.dialerProxy === 'string' ? sockopt.dialerProxy : '';
}

export function chainBlockReason(
  server: VlessConfig,
  chains: Record<string, string>,
): ChainBlock | undefined {
  const raw = server.rawConfig
    ? findRawProxyOutbound(server.rawConfig.outbounds)
    : undefined;
  if (server.protocol === 'wireguard' || raw?.protocol === 'wireguard') {
    return 'wireguard';
  }
  if (raw && dialerOf(raw)) return 'ownDialer';
  const isVia = Object.entries(chains).some(
    ([id, via]) => via === server.uuid && id !== server.uuid,
  );
  return isVia ? 'usedAsVia' : undefined;
}

/** Servers `server` can go through: any other one that goes direct itself. */
export function chainCandidates(
  server: VlessConfig,
  servers: readonly VlessConfig[],
  chains: Record<string, string>,
): VlessConfig[] {
  return servers.filter(
    (candidate) => candidate.uuid !== server.uuid && !chains[candidate.uuid],
  );
}

/**
 * Puts the first server's tunnel in front of `cfg`'s: `cfg`'s `proxy` dials
 * through it (`sockopt.dialerProxy`), so the second server sees only the first
 * one's address. The first server's outbound comes with the ones it dials
 * through itself (a JSON config's fragment `freedom`, say), renamed.
 * @see https://xtls.github.io/config/transport.html#sockoptobject
 */
export function attachChain(cfg: XrayConfig, viaCfg: XrayConfig): void {
  const proxy = cfg.outbounds?.find((outbound) => outbound?.tag === 'proxy');
  if (!proxy) throw new Error('Chained config has no proxy outbound.');
  if (proxy.protocol === 'wireguard') {
    throw new Error(
      'A WireGuard server cannot be reached through another one.',
    );
  }
  if (dialerOf(proxy)) {
    throw new Error(
      'This server already dials through an outbound of its own.',
    );
  }

  const byTag = new Map<string, XrayOutbound>();
  for (const outbound of viaCfg.outbounds ?? []) {
    if (outbound?.tag) byTag.set(outbound.tag, outbound);
  }
  const renamed = new Map<string, string>();
  const picked: XrayOutbound[] = [];
  const pick = (tag: string): void => {
    if (renamed.has(tag)) return;
    const outbound = byTag.get(tag);
    if (!outbound) throw new Error(`Chain outbound "${tag}" not found.`);
    renamed.set(
      tag,
      tag === 'proxy' ? CHAIN_VIA_TAG : `${CHAIN_VIA_TAG}-${tag}`,
    );
    picked.push(structuredClone(outbound));
    const next = dialerOf(outbound);
    if (next) pick(next);
  };
  pick('proxy');
  for (const outbound of picked) {
    outbound.tag = renamed.get(outbound.tag!);
    const sockopt = asNode(asNode(outbound.streamSettings)?.sockopt);
    if (sockopt && typeof sockopt.dialerProxy === 'string') {
      sockopt.dialerProxy = renamed.get(sockopt.dialerProxy);
    }
  }

  // Without a socket of its own, the second hop's socket options mean nothing.
  const attachDialer = (target: XrayOutbound): void => {
    const stream = asNode(target.streamSettings) ?? {};
    const sockopt = asNode(stream.sockopt) ?? {};
    delete sockopt.interface;
    delete sockopt.mark;
    delete sockopt.tcpMptcp;
    delete sockopt.tcpFastOpen;
    sockopt.dialerProxy = CHAIN_VIA_TAG;
    stream.sockopt = sockopt;
    target.streamSettings = stream;
  };
  attachDialer(proxy);
  const proxyUdp = cfg.outbounds?.find((o) => o?.tag === 'proxy-udp');
  if (proxyUdp) attachDialer(proxyUdp);

  const outbounds = cfg.outbounds!;
  outbounds.splice(outbounds.indexOf(proxy) + 1, 0, ...picked);
}
