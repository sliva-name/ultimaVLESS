import type { PerformanceSettings } from '@/shared/types';
import type {
  XrayConfig,
  XrayOutbound,
  XrayRoutingRule,
} from '@/shared/xray-types';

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

function record(value: unknown): Settings | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Settings)
    : undefined;
}

// Go decoded legacy JSON keys case-insensitively. Limit folding to these
// records, never arbitrary keys such as HTTP header names. The exact spelling
// wins on duplicates, including a previously pinned endpoint.
const knownKeys = new Set([
  'address',
  'port',
  'vnext',
  'servers',
  'users',
  'level',
  'email',
  ...Array.from(accountKeys.values()).flat(),
]);

function canonicalRecord(input: Settings): Settings {
  const result = { ...input };
  for (const [name, value] of Object.entries(input)) {
    const key = name.toLowerCase();
    if (name === key || !knownKeys.has(key)) continue;
    if (!Object.hasOwn(input, key)) result[key] = value;
    delete result[name];
  }
  return result;
}

/** A read-only view of the saved profile for import, validation and pinning. */
export function canonicalProxySettings(
  protocol: string,
  input: Settings | undefined,
): Settings | undefined {
  if (!input || !record(input) || !accountKeys.has(protocol)) return input;
  const settings = canonicalRecord(input);
  const field =
    protocol === 'vless' || protocol === 'vmess' ? 'vnext' : 'servers';
  const servers = settings[field];
  if (Array.isArray(servers)) {
    settings[field] = servers.map((value: unknown) => {
      const row = record(value);
      if (!row) return value;
      const server = canonicalRecord(row);
      if (Array.isArray(server.users)) {
        server.users = server.users.map((user: unknown) => {
          const account = record(user);
          return account ? canonicalRecord(account) : user;
        });
      }
      return server;
    });
  }
  return settings;
}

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
export function migrateLegacySettings(outbound: XrayOutbound): void {
  const { protocol } = outbound;
  const settings = canonicalProxySettings(protocol, outbound.settings);
  if (!settings || typeof settings !== 'object') return;
  outbound.settings = settings;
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
  if (typeof settings.address === 'string' && settings.address.trim() !== '') {
    return;
  }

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

export interface LegacyUdpPolicy {
  separateUdp: boolean;
  reject443: boolean;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => sameJsonValue(item, b[i]))
    );
  }
  const ra = record(a);
  const rb = record(b);
  if (!ra || !rb) return false;
  const keysA = Object.keys(ra);
  const keysB = Object.keys(rb);
  return (
    keysA.length === keysB.length &&
    keysA.every((k) => Object.hasOwn(rb, k) && sameJsonValue(ra[k], rb[k]))
  );
}

function isGeneratedUdp443BlockPair(
  rule: XrayRoutingRule | undefined,
  next: XrayRoutingRule | undefined,
): boolean {
  if (
    !rule ||
    !next ||
    rule.outboundTag !== 'block' ||
    rule.network !== 'udp' ||
    String(rule.port) !== '443' ||
    next.outboundTag !== 'proxy-udp' ||
    next.network !== 'udp'
  ) {
    return false;
  }
  const strip = (input: XrayRoutingRule): Settings => {
    const rest: Settings = { ...input };
    delete rest.port;
    delete rest.outboundTag;
    return rest;
  };
  return sameJsonValue(strip(rule), strip(next));
}

/** Rebuild the generated UDP path on re-import. Raw routing rules are
 * untrusted, and a saved clone may still contain the pre-pin address. */
export function takeLegacyUdpCopy(
  cfg: XrayConfig,
): LegacyUdpPolicy | undefined {
  const outbounds = cfg.outbounds;
  if (!Array.isArray(outbounds) || !Array.isArray(cfg.routing?.rules)) return;
  const udp = outbounds.find((o) => o?.tag === 'proxy-udp');
  if (!udp || (udp.protocol !== 'vless' && udp.protocol !== 'vmess')) return;
  const proxy = outbounds.find((o) => o?.tag === 'proxy');
  const native = record(proxy?.settings?.multiplex);
  if (
    !proxy ||
    proxy.protocol !== udp.protocol ||
    proxy.mux ||
    !native ||
    typeof native.maxInnerConns !== 'number' ||
    native.maxInnerConns <= 0 ||
    native.xudpMaxInnerConns !== 0 ||
    !cfg.routing.rules.some(
      (rule) => rule?.network === 'udp' && rule.outboundTag === 'proxy-udp',
    )
  )
    return;
  const reject443 = (native.xudpProxyUDP443 ?? 'reject') === 'reject';
  const rules = cfg.routing.rules;
  cfg.outbounds = outbounds.filter((o) => o !== udp);
  cfg.routing.rules = rules.filter(
    (rule, index) =>
      rule?.outboundTag !== 'proxy-udp' &&
      !(reject443 && isGeneratedUdp443BlockPair(rule, rules[index + 1])),
  );
  return {
    separateUdp: true,
    reject443,
  };
}

/** v26.12.22 ignores outbound.mux. Only VLESS and VMess implement multiplex. */
export function applyMultiplex(
  outbound: XrayOutbound,
  perf: PerformanceSettings,
): LegacyUdpPolicy | undefined {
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
  const udp443 = mux ? mux.xudpProxyUDP443 || 'reject' : perf.xudpProxyUDP443;
  if (tcp || udp || xdrive) {
    settings.multiplex = {
      maxInnerConns: tcp,
      xudpMaxInnerConns: udp,
      xudpProxyUDP443: xdrive && udp443 === 'skip' ? 'reject' : udp443,
    };
  }
  if (!mux || xdrive || outbound.tag !== 'proxy' || udp) return;
  // With a TCP pool, zero shares it and a negative XUDP limit used to
  // bypass it. Without a pool the new core ignores reject altogether.
  const separateUdp = tcp > 0 && (mux.xudpConcurrency ?? 0) < 0;
  if (separateUdp || (!tcp && udp443 === 'reject')) {
    return { separateUdp, reject443: udp443 === 'reject' };
  }
}

function migratePostLimit(settings: Settings): void {
  // Scalar zero means the core default. A range including zero can no
  // longer be loaded. Use its upper bound to avoid randomly tiny POSTs
  // with the default 30 ms gap, without exceeding the provider's limit.
  const value = settings.scMaxEachPostBytes;
  if (typeof value !== 'string') return;
  const range = /^(-?\d+)-(-?\d+)$/.exec(value);
  if (!range) return;
  const a = Number(range[1]);
  const b = Number(range[2]);
  const top = Math.max(a, b);
  if (Math.min(a, b) <= 0 && top > 0) settings.scMaxEachPostBytes = top;
}

/** Apply to raw profiles and structured links, including a separate
 * download transport. The saved subscription remains the source of truth. */
export function migrateXhttp(outbound: XrayOutbound): void {
  let stream = record(outbound.streamSettings);
  while (stream) {
    const transport = stream.method ?? stream.network;
    if (transport !== 'xhttp' && transport !== 'splithttp') return;
    const quic = record(record(stream.finalmask)?.quicParams);
    if (
      typeof quic?.congestion === 'string' &&
      quic.congestion.toLowerCase() === 'brutal'
    ) {
      // Mirror Xray's decideHTTPVersion. Only a sole h3 ALPN uses QUIC.
      // Other XHTTP paths ignored this option before the stricter parser.
      const alpn = record(stream.tlsSettings)?.alpn;
      if (
        stream.security === 'tls' &&
        Array.isArray(alpn) &&
        alpn.length === 1 &&
        alpn[0] === 'h3'
      ) {
        // Plain Brutal requires Hysteria negotiation. Without a configured
        // uplink leave the HTTP/3 congestion control at Xray's default (BBR).
        if (Number.parseFloat(String(quic.brutalUp)) > 0)
          quic.congestion = 'force-brutal';
        else delete quic.congestion;
      } else {
        delete quic.congestion;
      }
    }
    const settings =
      record(stream.xhttpSettings) ?? record(stream.splithttpSettings);
    if (!settings) return;
    migratePostLimit(settings);
    const extra = record(settings.extra);
    if (extra) migratePostLimit(extra);
    stream = record((extra ?? settings).downloadSettings);
  }
}

/** Only the unconditional deny rule emitted by blockingSettings is safe
 * for the reserved tag. A selector, another rule or a dialer would change
 * which destinations can escape the block. */
export function isBlockingFirewall(outbound: XrayOutbound): boolean {
  const { protocol, settings } = outbound;
  if (
    protocol !== 'freedom' ||
    !settings ||
    Object.keys(outbound).some(
      (key) => !['protocol', 'tag', 'settings'].includes(key),
    ) ||
    Object.keys(settings).length !== 1
  )
    return false;
  const rules = settings.firewall;
  if (!Array.isArray(rules) || rules.length !== 1) return false;
  const rule = record(rules[0]);
  return (
    !!rule &&
    rule.action === 'block' &&
    rule.delay === 0 &&
    rule.logLevel === 'none' &&
    Object.keys(rule).every((key) =>
      ['action', 'delay', 'logLevel', 'reply'].includes(key),
    )
  );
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
