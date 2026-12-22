import type { PerformanceSettings } from '@/shared/types';
import type { XrayOutbound } from '@/shared/xray-types';

type Settings = Record<string, unknown>;

// Only copy fields the protocol reads. In particular, a nested user must
// never replace the endpoint pinned by the kill switch.
const accountKeys = new Map([
  [
    'vless',
    ['id', 'flow', 'encryption', 'seed', 'reverse', 'testpre', 'testseed'],
  ],
  ['vmess', ['id', 'security', 'experiments']],
  ['trojan', ['password']],
  ['shadowsocks', ['password', 'method']],
  ['socks', ['user', 'pass']],
  ['http', ['user', 'pass']],
]);

function onlyRecord(value: unknown, field: string): Settings {
  if (
    !Array.isArray(value) ||
    value.length !== 1 ||
    !value[0] ||
    typeof value[0] !== 'object' ||
    Array.isArray(value[0])
  ) {
    throw new Error(`Legacy outbound requires exactly one entry in ${field}.`);
  }
  return value[0] as Settings;
}

/** Called only on the private copy of a raw subscription, before validation. */
export function migrateLegacySettings({
  protocol,
  settings,
}: XrayOutbound): void {
  if (!settings || typeof settings !== 'object') return;
  if (protocol === 'freedom' && 'finalRules' in settings) {
    settings.firewall ??= settings.finalRules;
    delete settings.finalRules;
    return;
  }

  const keys = accountKeys.get(protocol);
  if (!keys) return;
  const vnext = protocol === 'vless' || protocol === 'vmess';
  const field = vnext ? 'vnext' : 'servers';
  if (!(field in settings)) return;
  const legacy = settings[field];
  delete settings[field];
  // The old core preferred a flat address whenever both formats existed.
  if (settings.address != null) return;

  const server = onlyRecord(legacy, field);
  settings.address = server.address;
  settings.port = server.port;
  let account = server;
  if (vnext) {
    account = onlyRecord(server.users, 'users');
  } else if (protocol === 'http' || protocol === 'socks') {
    const users = server.users ?? [];
    account =
      Array.isArray(users) && users.length === 0
        ? {}
        : onlyRecord(users, 'users');
  }
  for (const key of ['level', 'email', ...keys]) {
    if (key in account) settings[key] = account[key];
    else delete settings[key];
  }
}

/** v26.12.22 ignores outbound.mux. Only VLESS and VMess implement multiplex. */
export function applyMultiplex(
  outbound: XrayOutbound,
  perf: PerformanceSettings,
): void {
  const { protocol, settings, streamSettings, mux } = outbound;
  delete outbound.mux;
  if (!settings || (protocol !== 'vless' && protocol !== 'vmess')) return;
  const transport = streamSettings?.method ?? streamSettings?.network;
  const xdrive = transport === 'xdrive';
  // Vision + XUDP stalls TUN DNS. XHTTP has its own XMUX.
  if (
    (protocol === 'vless' &&
      typeof settings.flow === 'string' &&
      settings.flow.trim()) ||
    transport === 'xhttp' ||
    transport === 'splithttp' ||
    transport === 'grpc' ||
    transport === 'hysteria'
  ) {
    delete settings.multiplex;
    return;
  }
  if (settings.multiplex != null) {
    const native = settings.multiplex as Settings;
    if (xdrive && native.xudpProxyUDP443 === 'skip')
      native.xudpProxyUDP443 = 'reject';
    return;
  }

  const enabled = mux
    ? mux.enabled
    : outbound.tag === 'proxy' && perf.muxEnabled;
  if (!enabled && !xdrive) return;
  // Legacy TCP defaulted to 128, and XUDP shared the TCP pool at zero.
  // Negative limits disabled a pool. The new core rejects negative values.
  const tcp = mux ? Math.max(0, mux.concurrency || 128) : perf.muxConcurrency;
  const udp = mux
    ? Math.max(0, mux.xudpConcurrency ?? 0)
    : perf.xudpConcurrency;
  if (!tcp && !udp && !xdrive) return;
  const udp443 = mux ? mux.xudpProxyUDP443 || 'reject' : perf.xudpProxyUDP443;
  settings.multiplex = {
    maxInnerConns: tcp,
    xudpMaxInnerConns: udp,
    xudpProxyUDP443: xdrive && udp443 === 'skip' ? 'reject' : udp443,
  };
}

/** Matches the former blackhole outbound, including optional HTTP or custom replies. */
export function blockingSettings(reply?: unknown): Settings {
  return {
    firewall: [
      {
        action: 'block',
        delay: 0,
        logLevel: 'none',
        ...(reply ? { reply } : {}),
      },
    ],
  };
}
