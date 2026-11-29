import type { PerformanceSettings } from '@/shared/types';
import type {
  XrayConfig,
  XrayInbound,
  XrayRoutingRule,
} from '@/shared/xray-types';

export const DNS_OUTBOUND_TAG = 'dns-out';
/**
 * Tags traffic the built-in DNS module originates, so routing can pin it to the
 * proxy outbound via `inboundTag`. Without this the module's upstream queries
 * follow generic rules and can fall through to `direct`.
 * @see https://xtls.github.io/config/dns.html
 */
export const DNS_MODULE_TAG = 'dns-module';
export const PROXY_OUTBOUND_TAG = 'proxy';

type MutableConfigNode = Record<string, unknown>;
type MutableOutbound = MutableConfigNode & {
  protocol?: string;
  tag?: string;
  settings?: MutableConfigNode;
  streamSettings?: MutableConfigNode;
};

/** FakeDNS pools: the ones Xray's docs use, as large as Xray allows. */
const FAKE_DNS_POOL_V4 = { ipPool: '198.18.0.0/15', poolSize: 65535 };
const FAKE_DNS_POOL_V6 = { ipPool: 'fc00::/18', poolSize: 65535 };

/** The remote resolvers' IPs: the TUN adapter and dns-out need plain ones. */
function remoteDnsIps(perf: PerformanceSettings): string[] {
  return perf.remoteDnsServers.length > 0
    ? [...perf.remoteDnsServers]
    : ['1.1.1.1', '1.0.0.1'];
}

/** A resolver IP as an Xray DNS server in the chosen protocol. */
function remoteDnsServer(ip: string, perf: PerformanceSettings): string {
  switch (perf.remoteDnsTransport) {
    case 'https':
      // Cloudflare, Google and Quad9 hold certificates for these IPs.
      return `https://${ip}/dns-query`;
    case 'tcp':
      return `tcp://${ip}`;
    default:
      return ip;
  }
}

function usesFakeDns(
  perf: PerformanceSettings,
  options: { tunMode?: boolean },
): boolean {
  // Only the system's queries, which reach Xray in TUN mode, get fake IPs.
  return options.tunMode === true && perf.fakeDns;
}

export function buildDnsObject(
  perf: PerformanceSettings,
  options: { tunMode?: boolean } = {},
): Record<string, unknown> {
  const servers: string[] = remoteDnsIps(perf).map((ip) =>
    remoteDnsServer(ip, perf),
  );
  // Xray's own lookups skip FakeDNS; dns-out's hijacked A/AAAA get it.
  if (usesFakeDns(perf, options)) servers.unshift('fakedns');
  return {
    servers,
    // Proxy has no IPv6 path, so AAAA would leave the machine off-tunnel.
    // TUN still routes `::/0`; the user picks the strategy (default UseIPv4
    // skips Windows AAAA-first hangs of ~10–12s on slow nodes).
    queryStrategy: options.tunMode ? perf.tunDnsQueryStrategy : 'UseIPv4',
    tag: DNS_MODULE_TAG,
    // Without this, a failed remote resolver falls through to later entries —
    // including any `localhost` a subscription might have injected before we
    // started replacing the dns object wholesale.
    disableFallback: true,
  };
}

/**
 * DNS outbound for the queries the OS sends into the TUN. The built-in DNS
 * module only answers A/AAAA (`hijack`); every other type (HTTPS/SVCB, SRV,
 * TXT, MX …) would get an empty answer, so those go to the primary remote
 * resolver instead, through the proxy rather than in plaintext past it.
 * @see https://xtls.github.io/config/outbounds/dns.html
 */
export function ensureDnsOutbound(
  cfg: XrayConfig,
  primaryDnsIp: string,
  network: 'udp' | 'tcp' = 'udp',
): void {
  if (!Array.isArray(cfg.outbounds)) cfg.outbounds = [];
  const outbounds = cfg.outbounds as MutableOutbound[];
  const settings = {
    rewriteNetwork: network,
    rewriteAddress: primaryDnsIp,
    rewritePort: 53,
    rules: [{ action: 'hijack', qType: '1,28' }, { action: 'direct' }],
  };
  // `direct` dials the rewritten resolver with this outbound's own dialer.
  const streamSettings = { sockopt: { dialerProxy: PROXY_OUTBOUND_TAG } };

  const existing = outbounds.find((o) => o?.tag === DNS_OUTBOUND_TAG);
  if (existing) {
    existing.protocol = 'dns';
    existing.settings = settings;
    existing.streamSettings = streamSettings;
    return;
  }

  // Keep proxy first; insert dns-out before freedom/blackhole auxiliaries.
  const insertAt = Math.max(
    1,
    outbounds.findIndex((o) => o?.tag === 'direct'),
  );
  const index = insertAt === -1 ? outbounds.length : insertAt;
  outbounds.splice(index, 0, {
    tag: DNS_OUTBOUND_TAG,
    protocol: 'dns',
    settings,
    streamSettings,
  });
}

/** Route OS DNS (TUN) to dns-out before private/catch-all rules. */
export function ensureDnsHijackRule(rules: XrayRoutingRule[]): void {
  const isDnsHijack = (rule: XrayRoutingRule | undefined): boolean =>
    !!rule &&
    rule.outboundTag === DNS_OUTBOUND_TAG &&
    String(rule.port) === '53';

  const withoutOld = rules.filter((rule) => !isDnsHijack(rule));
  rules.length = 0;
  rules.push(...withoutOld);

  const dnsRule: XrayRoutingRule = {
    type: 'field',
    port: '53',
    network: 'udp,tcp',
    outboundTag: DNS_OUTBOUND_TAG,
  };

  rules.unshift(dnsRule);
}

/**
 * Pins queries originating from the built-in DNS module to the proxy outbound.
 * Must sit ahead of the port-53 hijack rule, otherwise the module's own upstream
 * query would match `port: 53` and be fed back into itself.
 */
export function ensureDnsModulePinnedToProxy(
  cfg: XrayConfig,
  rules: XrayRoutingRule[],
): void {
  const hasProxyOutbound =
    Array.isArray(cfg.outbounds) &&
    cfg.outbounds.some((o) => o?.tag === PROXY_OUTBOUND_TAG);
  if (!hasProxyOutbound) return;

  const isPin = (rule: XrayRoutingRule | undefined): boolean =>
    !!rule &&
    Array.isArray(rule.inboundTag) &&
    rule.inboundTag.includes(DNS_MODULE_TAG);

  const withoutOld = rules.filter((rule) => !isPin(rule));
  rules.length = 0;
  rules.push(...withoutOld);

  rules.unshift({
    type: 'field',
    inboundTag: [DNS_MODULE_TAG],
    outboundTag: PROXY_OUTBOUND_TAG,
  });
}

export function applyRemoteDnsSettings(
  cfg: XrayConfig,
  perf: PerformanceSettings,
  options: { tunMode: boolean },
): void {
  // Replaced, not merged: a subscription-supplied `dns` object can pin arbitrary
  // `hosts` (domain -> attacker-controlled IP) or append servers that resolve
  // outside the tunnel.
  const dnsObject = buildDnsObject(perf, { tunMode: options.tunMode });
  cfg.dns = dnsObject;

  if (!cfg.routing || typeof cfg.routing !== 'object') {
    cfg.routing = { domainStrategy: perf.domainStrategy, rules: [] };
  }
  if (!Array.isArray(cfg.routing.rules)) {
    cfg.routing.rules = [];
  }
  const rules = cfg.routing.rules as XrayRoutingRule[];

  if (options.tunMode) {
    const ips = remoteDnsIps(perf);
    syncTunInboundDns(cfg, ips);
    // The other query types go to the resolver as they are; over TCP unless
    // the resolvers are asked over UDP anyway.
    ensureDnsOutbound(
      cfg,
      ips[0] ?? '1.1.1.1',
      perf.remoteDnsTransport === 'udp' ? 'udp' : 'tcp',
    );
    ensureDnsHijackRule(rules);
  }

  if (usesFakeDns(perf, options)) {
    cfg.fakedns =
      perf.tunDnsQueryStrategy === 'UseIPv4'
        ? [{ ...FAKE_DNS_POOL_V4 }]
        : [{ ...FAKE_DNS_POOL_V4 }, { ...FAKE_DNS_POOL_V6 }];
    sniffFakeDnsOnTun(cfg);
  } else {
    // A subscription's pools would hand out addresses nothing maps back.
    delete cfg.fakedns;
  }

  ensureDnsModulePinnedToProxy(cfg, rules);
}

/**
 * The `fakedns` sniffer maps a fake address back to its domain; Xray then
 * dials the domain even with `routeOnly`, so a fake IP never leaves the core.
 */
function sniffFakeDnsOnTun(cfg: XrayConfig): void {
  for (const inbound of cfg.inbounds ?? []) {
    if (!inbound || (inbound.protocol !== 'tun' && inbound.tag !== 'tun-in')) {
      continue;
    }
    const sniffing = (inbound.sniffing ?? {}) as MutableConfigNode;
    const destOverride = Array.isArray(sniffing.destOverride)
      ? (sniffing.destOverride as string[])
      : [];
    inbound.sniffing = {
      ...sniffing,
      enabled: true,
      destOverride: destOverride.includes('fakedns')
        ? destOverride
        : ['fakedns', ...destOverride],
    } as XrayInbound['sniffing'];
  }
}

function syncTunInboundDns(cfg: XrayConfig, servers: string[]): void {
  if (!Array.isArray(cfg.inbounds) || servers.length === 0) return;
  for (const inbound of cfg.inbounds) {
    if (!inbound || (inbound.protocol !== 'tun' && inbound.tag !== 'tun-in')) {
      continue;
    }
    const settings =
      inbound.settings && typeof inbound.settings === 'object'
        ? { ...inbound.settings }
        : {};
    settings.dns = [...servers];
    inbound.settings = settings;
  }
}
