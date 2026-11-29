import type { ConnectionMode, PerformanceSettings } from '@/shared/types';
import type { XrayConfig } from '@/shared/xray-types';

type Node = Record<string, unknown>;

function asNode(value: unknown): Node | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Node)
    : undefined;
}

/**
 * This device's socket options on the outbounds that dial by themselves: the
 * tunnel (`proxy`) and `direct`. One that dials through another outbound
 * (`dialerProxy`) has no socket of its own, and WireGuard takes no
 * streamSettings. Values a JSON config sets itself are kept.
 * @see https://xtls.github.io/config/transport.html#sockoptobject
 */
export function applySocketOptions(
  cfg: XrayConfig,
  perf: Pick<PerformanceSettings, 'tcpMptcp' | 'socketMark' | 'bindInterface'>,
  mode: ConnectionMode,
): void {
  // SO_MARK needs CAP_NET_ADMIN, which Xray has only when elevated for TUN;
  // in TUN mode Xray binds its sockets itself (autoOutboundsInterface).
  const mark = mode === 'tun' ? perf.socketMark : 0;
  const bindTo = mode === 'proxy' ? perf.bindInterface : '';
  if (!perf.tcpMptcp && !mark && !bindTo) return;

  for (const outbound of cfg.outbounds ?? []) {
    if (!outbound || outbound.protocol === 'wireguard') continue;
    const isProxy = outbound.tag === 'proxy';
    const isDirect =
      outbound.tag === 'direct' && outbound.protocol === 'freedom';
    if (!isProxy && !isDirect) continue;

    const stream = asNode(outbound.streamSettings) ?? {};
    const sockopt = asNode(stream.sockopt) ?? {};
    if (sockopt.dialerProxy) continue;
    // MPTCP only helps where the other end speaks it: the server, not sites.
    if (perf.tcpMptcp && isProxy) sockopt.tcpMptcp ??= true;
    if (mark) sockopt.mark ??= mark;
    if (bindTo) sockopt.interface ??= bindTo;
    stream.sockopt = sockopt;
    outbound.streamSettings = stream;
  }
}
