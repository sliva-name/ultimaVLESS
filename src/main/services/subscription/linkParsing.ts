import { VlessConfig } from '@/shared/types';
import {
  createHashedIdentityToken,
  createStableServerId,
} from '@/shared/serverIdentity';
import { logger } from '@/main/services/LoggerService';
import {
  addUdpMasks,
  hasUdpMask,
  isDialingUdpMask,
  migrateLegacyUdpHop,
} from '@/main/services/configGenerator/outboundCompat';
import { isBrutalMbps } from '@/shared/hysteriaBandwidth';
import { redactUrl } from '@/main/utils/redactUrl';
import { unbracketIpv6 } from '@/shared/networkAddresses';

function safeDecodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isTruthyQueryParam(value: string | null): boolean {
  if (!value) return false;
  const normalized = value.toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function parseOptionalBooleanQueryParam(
  value: string | null,
): boolean | undefined {
  if (!value) return undefined;
  const normalized = value.toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'no') {
    return false;
  }
  return undefined;
}

function parseOptionalIntegerQueryParam(
  value: string | null,
): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function normalizeLinkForParsing(link: string): string {
  return link.trim().replace(/&amp;/gi, '&');
}

function decodeBase64Url(value: string): string | null {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(
    normalized.length + ((4 - (normalized.length % 4)) % 4),
    '=',
  );
  try {
    return Buffer.from(padded, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

function parseMethodPassword(value: string): {
  method: string;
  password: string;
} | null {
  const colonIndex = value.indexOf(':');
  if (colonIndex <= 0) return null;
  const method = value.slice(0, colonIndex);
  const password = value.slice(colonIndex + 1);
  if (!method || !password) return null;
  return { method, password };
}

function parsePluginParams(value: string | null): Map<string, string> {
  const params = new Map<string, string>();
  if (!value) return params;
  for (const part of value.split(';')) {
    if (!part) continue;
    const equalsIndex = part.indexOf('=');
    if (equalsIndex < 0) {
      params.set(part.toLowerCase(), 'true');
      continue;
    }
    const key = part.slice(0, equalsIndex).toLowerCase();
    const rawValue = part.slice(equalsIndex + 1);
    params.set(key, safeDecodeComponent(rawValue));
  }
  return params;
}

function parseJsonObjectParam(
  params: URLSearchParams,
  name: string,
): Record<string, unknown> | undefined {
  const value = params.get(name);
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Only the name: the value can hold obfs passwords.
    logger.warn('SubscriptionService', 'Ignoring invalid JSON query param', {
      param: name,
    });
  }
  return undefined;
}

/**
 * Panels such as 3x-ui put the server's whole `streamSettings.finalmask`
 * (`tcp`, `udp`, `quicParams`) into `fm` as JSON. Masks stay out of server
 * ids: a refresh then keeps an already imported server selected.
 */
function parseFinalmaskParam(
  params: URLSearchParams,
): Record<string, unknown> | undefined {
  const finalmask = parseJsonObjectParam(params, 'fm');
  // Turn a legacy hop into its mask now, so it wins over link hop params.
  if (finalmask) migrateLegacyUdpHop(finalmask);
  return finalmask;
}

/**
 * Validates a port list as Xray's `PortList` reads it (`443`,
 * `20000-30000`, `443,20000-30000`) and returns its first port.
 */
function firstPortOfList(value: string): number | null {
  let first: number | null = null;
  for (const item of value.split(',')) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(trimmed);
    if (!match) return null;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    if (from < 1 || to > 65535 || from > to) return null;
    first ??= from;
  }
  return first;
}

/** Port hopping as a `udphop` mask, unless the finalmask dials by itself. */
function withUdpHop(
  finalmask: Record<string, unknown> | undefined,
  settings: Record<string, unknown>,
): Record<string, unknown> {
  if (Array.isArray(finalmask?.udp) && finalmask.udp.some(isDialingUdpMask)) {
    return finalmask;
  }
  const next = finalmask ?? {};
  addUdpMasks(next, [{ type: 'udphop', settings }]);
  return next;
}

const KCP_HEADER_MASKS = new Map([
  ['dns', 'dns'],
  ['dtls', 'dtls'],
  ['srtp', 'srtp'],
  ['utp', 'utp'],
  ['wechat-video', 'wechat'],
  ['wireguard', 'wireguard'],
]);

/**
 * Xray 26 ignores `kcpSettings.header`/`seed`; legacy mKCP obfuscation now
 * comes from `mkcp-legacy` UDP masks. Seed goes first so the header wraps
 * the cipher on the wire. `mkcp-legacy` masks from `fm` win.
 */
function withMkcpLegacyMasks(
  finalmask: Record<string, unknown> | undefined,
  params: URLSearchParams,
): Record<string, unknown> | undefined {
  const headerType = (params.get('headerType') ?? '').trim().toLowerCase();
  const seed = params.get('seed') ?? '';
  const hasHeader = headerType !== '' && headerType !== 'none';
  if (!hasHeader && !seed) return finalmask;
  if (hasUdpMask(finalmask, 'mkcp-legacy')) return finalmask;
  const header = hasHeader ? KCP_HEADER_MASKS.get(headerType) : '';
  // Xray rejects an unknown header outright.
  if (header === undefined) return finalmask;

  const masks: unknown[] = [];
  if (seed) {
    masks.push({ type: 'mkcp-legacy', settings: { header: '', value: seed } });
  }
  if (header) {
    masks.push({ type: 'mkcp-legacy', settings: { header, value: '' } });
  }
  const next = finalmask ?? {};
  addUdpMasks(next, masks);
  return next;
}

/** Link schemes the client imports; `http(s)` only as {@link httpProxyParts} allows. */
const LINK_SCHEMES = [
  'vless',
  'vmess',
  'trojan',
  'ss',
  'hy2',
  'hysteria2',
  'wireguard',
  'wg',
  'socks',
  'socks5',
  'socks5h',
  'http',
  'https',
] as const;

/** Up to whitespace or a common HTML delimiter, so links in markup stay valid. */
const LINK_BODY = '[^\\s<>"\'`]+';

/**
 * Proxy links, wherever they stand, also inside another URL
 * (`https://t.me/share/url?url=vless://…`). Longer schemes first: `socks5h`
 * before `socks5`, `vmess` before its tail `ss`.
 */
const LINK_PATTERN = new RegExp(
  `(?:${LINK_SCHEMES.filter((scheme) => scheme !== 'http' && scheme !== 'https')
    .sort((a, b) => b.length - a.length)
    .join('|')}):\\/\\/${LINK_BODY}`,
  'gi',
);

/**
 * HTTP proxy candidates, matched on their own: in the pattern above a whole
 * `https://` URL would swallow the links inside it and then be dropped.
 */
const HTTP_LINK_PATTERN = new RegExp(`https?:\\/\\/${LINK_BODY}`, 'gi');

function linkScheme(link: string): string {
  const end = link.indexOf('://');
  return end > 0 ? link.slice(0, end).toLowerCase() : '';
}

/**
 * An `http(s)://` link names an HTTP proxy, not a subscription or a page, only
 * with a port, no path or query, and a login (`user:pass@`, or base64 as
 * v2rayN writes it) or a `#name`: subscription URLs carry a path.
 */
function httpProxyParts(link: string): LinkParts | null {
  const scheme = linkScheme(link);
  if (scheme !== 'http' && scheme !== 'https') return null;
  const parts = splitLink(normalizeLinkForParsing(link));
  if (!parts || parts.port === null || parts.host.includes('/')) return null;
  if ([...parts.params.keys()].length > 0) return null;
  return parts.userinfo || parts.name ? parts : null;
}

export function isSupportedLink(link: string): boolean {
  const scheme = linkScheme(link);
  if (scheme === 'http' || scheme === 'https') {
    return httpProxyParts(link) !== null;
  }
  return (LINK_SCHEMES as readonly string[]).includes(scheme);
}

/**
 * Happ's encrypted subscription links (`happ://crypt/…` up to `crypt5`) carry
 * the subscription URL encrypted with a key only the Happ app holds, so they
 * cannot be imported here. Matched at the start of the text or of a line, not
 * inside another URL.
 */
const HAPP_ENCRYPTED_LINK = /(?:^|\s)happ:\/\/crypt\d*\//i;

export const HAPP_ENCRYPTED_LINK_ERROR =
  'This is an encrypted Happ link (happ://crypt…): only the Happ app can open it. Ask your provider for a regular subscription link starting with https://';

export function containsHappEncryptedLink(input: string): boolean {
  return HAPP_ENCRYPTED_LINK.test(input);
}

function trimLinkEnd(link: string): string {
  return link
    .replace(/(?:&quot;|&apos;|&#34;|&#39;)+$/gi, '')
    .replace(/[)\],.;]+$/g, '')
    .trim();
}

export function extractSupportedLinks(input: string): string[] {
  const found: Array<{ at: number; link: string }> = [];
  const taken: Array<[number, number]> = [];
  for (const match of input.matchAll(LINK_PATTERN)) {
    const link = trimLinkEnd(match[0]);
    if (!isSupportedLink(link)) continue;
    found.push({ at: match.index, link });
    taken.push([match.index, match.index + match[0].length]);
  }
  for (const match of input.matchAll(HTTP_LINK_PATTERN)) {
    // Text inside a proxy link (its #name, say) is not a proxy of its own.
    if (taken.some(([from, to]) => match.index >= from && match.index < to)) {
      continue;
    }
    const link = trimLinkEnd(match[0]);
    if (isSupportedLink(link)) found.push({ at: match.index, link });
  }
  return found.sort((a, b) => a.at - b.at).map((entry) => entry.link);
}

const LINK_TRANSPORTS: readonly string[] = [
  'tcp',
  'raw',
  'kcp',
  'mkcp',
  'ws',
  'websocket',
  'http',
  'grpc',
  'quic',
  'xhttp',
  'splithttp',
  'httpupgrade',
];

/** `alpn=h2,http/1.1` — comma-separated, as the share-link standard has it. */
function parseAlpnParam(value: string | null): string[] | undefined {
  if (!value) return undefined;
  const alpn = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  return alpn.length > 0 ? alpn : undefined;
}

type LinkStreamParams = Pick<
  VlessConfig,
  | 'type'
  | 'security'
  | 'sni'
  | 'fp'
  | 'pbk'
  | 'sid'
  | 'spx'
  | 'path'
  | 'host'
  | 'serviceName'
  | 'authority'
  | 'mode'
  | 'xhttpExtra'
  | 'noGRPCHeader'
  | 'allowInsecure'
  | 'alpn'
  | 'headerType'
  | 'pinnedPeerCertSha256'
  | 'verifyPeerCertByName'
  | 'mldsa65Verify'
  | 'echConfigList'
  | 'finalmask'
>;

/**
 * Transport and TLS/REALITY parameters. The share-link standard is written
 * for VLESS/VMess, but panels (3x-ui, Marzban, Remnawave) put the same ones on
 * trojan:// links, REALITY and XHTTP included.
 * @see https://github.com/XTLS/Xray-core/discussions/716
 */
function parseLinkStreamParams(
  params: URLSearchParams,
  defaultSecurity: 'tls' | 'none',
): LinkStreamParams | null {
  const typeValue = (params.get('type') || 'tcp').trim().toLowerCase();
  // `h2` is the old name of the standard's `http` (HTTP/2), which the
  // compiler then rejects with a pointer to XHTTP.
  const transport =
    typeValue === 'h2' ? 'http' : typeValue === 'none' ? 'tcp' : typeValue;
  if (!LINK_TRANSPORTS.includes(transport)) {
    // A RAW config in its place would never connect.
    logger.warn('SubscriptionService', 'Skipping link', {
      reason: 'unsupported transport',
      type: typeValue,
    });
    return null;
  }
  const type = transport as VlessConfig['type'];
  const securityValue = params.get('security') || defaultSecurity;
  const security = (
    ['reality', 'tls', 'none'].includes(securityValue)
      ? securityValue
      : defaultSecurity
  ) as VlessConfig['security'];
  const fm = parseFinalmaskParam(params);
  // v2rayN / 3x-ui export RAW HTTP camouflage as `headerType=http`; for mKCP
  // the same parameter names a legacy header mask.
  const isRaw = type === 'tcp' || type === 'raw';
  const headerType = (params.get('headerType') ?? '').trim().toLowerCase();
  return {
    type,
    security,
    sni: params.get('sni') ?? undefined,
    fp: params.get('fp') ?? undefined,
    pbk: params.get('pbk') ?? undefined,
    sid: params.get('sid') ?? undefined,
    spx: params.get('spx') ?? undefined,
    path: params.get('path') ?? undefined,
    host: params.get('host') ?? undefined,
    serviceName: params.get('serviceName') ?? undefined,
    authority: params.get('authority') || undefined,
    mode: params.get('mode') ?? undefined,
    xhttpExtra: parseJsonObjectParam(params, 'extra'),
    noGRPCHeader: parseOptionalBooleanQueryParam(params.get('noGRPCHeader')),
    allowInsecure:
      isTruthyQueryParam(params.get('insecure')) ||
      isTruthyQueryParam(params.get('allowInsecure')),
    alpn: parseAlpnParam(params.get('alpn')),
    headerType: isRaw && headerType === 'http' ? 'http' : undefined,
    pinnedPeerCertSha256:
      params.get('pinnedPeerCertSha256') ?? params.get('pcs') ?? undefined,
    verifyPeerCertByName:
      params.get('verifyPeerCertByName') ?? params.get('vcn') ?? undefined,
    mldsa65Verify:
      params.get('mldsa65Verify') ?? params.get('pqv') ?? undefined,
    echConfigList: params.get('ech') ?? undefined,
    finalmask:
      type === 'kcp' || type === 'mkcp' ? withMkcpLegacyMasks(fm, params) : fm,
  };
}

function parseVlessLink(
  link: string,
  identitySalt?: string,
): VlessConfig | null {
  try {
    const normalizedLink = normalizeLinkForParsing(link);
    const parsedUrl = new URL(normalizedLink);
    if (parsedUrl.protocol !== 'vless:') return null;

    const uuid = safeDecodeComponent(parsedUrl.username || '');
    // Ids keep the bracketed form so existing IPv6 servers keep theirs.
    const idHost = parsedUrl.hostname || '';
    const address = unbracketIpv6(idHost);
    // `vless://uuid@host?...` without an explicit port defaults to 443.
    const port = parsedUrl.port ? Number(parsedUrl.port) : 443;
    if (
      !uuid ||
      !address ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    )
      return null;

    const name = parsedUrl.hash
      ? safeDecodeComponent(parsedUrl.hash.substring(1)) || 'Server'
      : 'Server';
    const params = parsedUrl.searchParams;

    const stream = parseLinkStreamParams(params, 'none');
    if (!stream) return null;
    const {
      type,
      security,
      sni,
      fp,
      pbk,
      sid,
      spx,
      path,
      host,
      serviceName,
      authority,
      mode,
      noGRPCHeader,
      allowInsecure,
    } = stream;
    const flow = params.get('flow') ?? undefined;
    const encryption = params.get('encryption') ?? undefined;
    const stableId = createStableServerId(uuid, idHost, port, [
      identitySalt,
      type,
      security,
      sni,
      fp,
      pbk,
      sid,
      spx,
      path,
      host,
      serviceName,
      flow,
      encryption,
      mode,
      params.get('extra') ?? undefined,
      noGRPCHeader === undefined ? undefined : String(noGRPCHeader),
      String(allowInsecure),
      // Appended last and only when set so existing server ids stay stable.
      ...(authority ? [authority] : []),
    ]);

    return {
      ...stream,
      uuid: stableId,
      userId: uuid,
      address,
      port,
      name,
      encryption,
      flow,
    };
  } catch {
    logger.error('SubscriptionService', 'Error parsing VLESS link', {
      link: redactUrl(link),
    });
    return null;
  }
}

function parseTrojanLink(link: string): VlessConfig | null {
  try {
    const normalizedLink = normalizeLinkForParsing(link);
    const parsedUrl = new URL(normalizedLink);
    if (parsedUrl.protocol !== 'trojan:') return null;

    const password = safeDecodeComponent(parsedUrl.username || '');
    const idHost = parsedUrl.hostname || '';
    const address = unbracketIpv6(idHost);
    // Trojan-Go URL scheme: the port defaults to 443.
    const port = parsedUrl.port ? Number(parsedUrl.port) : 443;
    if (
      !password ||
      !address ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    )
      return null;

    const name = parsedUrl.hash
      ? safeDecodeComponent(parsedUrl.hash.substring(1)) || 'Trojan Server'
      : 'Trojan Server';
    const params = parsedUrl.searchParams;
    const stream = parseLinkStreamParams(params, 'tls');
    if (!stream) return null;
    const { type, security } = stream;

    // Earlier builds read only tcp/ws/grpc and TLS; those links keep their id.
    const legacyNetwork =
      type === 'ws' || type === 'grpc'
        ? type
        : type === 'tcp' || type === 'raw'
          ? 'tcp'
          : undefined;
    const idParts = [
      legacyNetwork ?? 'tcp',
      security === 'none' ? 'none' : 'tls',
      params.get('sni') || '',
      params.get('fp') || '',
      params.get('path') || '',
      params.get('host') || '',
      params.get('serviceName') || '',
      String(stream.allowInsecure),
      // Appended last and only when set so existing server ids stay stable.
      ...(stream.authority ? [stream.authority] : []),
      ...(legacyNetwork
        ? []
        : [`type:${type}`, stream.mode, params.get('extra')]),
      ...(security === 'reality'
        ? ['reality', stream.pbk, stream.sid, stream.spx]
        : []),
    ];

    // Structured fields only; the runtime compiler adds inbounds, auxiliary
    // outbounds, and routing rules so imported links cannot produce half-baked
    // raw configs that crash Xray.
    return {
      ...stream,
      uuid: createStableServerId(
        createHashedIdentityToken('tj', password || 'trojan', idHost, port),
        idHost,
        port,
        idParts,
      ),
      address,
      port,
      name,
      protocol: 'trojan',
      password,
    };
  } catch {
    logger.error('SubscriptionService', 'Error parsing Trojan link', {
      link: redactUrl(link),
    });
    return null;
  }
}

/**
 * The Hysteria 2 URI may list several ports for port hopping
 * (`host:443,20000-30000`), which URL() rejects. Returns the link with just
 * the first port, plus the full list.
 */
function splitHysteria2Ports(link: string): { link: string; ports?: string } {
  const schemeEnd = link.indexOf('//');
  if (schemeEnd < 0) return { link };
  const authorityStart = schemeEnd + 2;
  const rest = link.slice(authorityStart);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd < 0 ? rest : rest.slice(0, authorityEnd);
  const hostStart = authority.lastIndexOf('@') + 1;
  const hostPort = authority.slice(hostStart);
  const colon = hostPort.startsWith('[')
    ? hostPort.indexOf(']:') + 1
    : hostPort.indexOf(':');
  if (colon <= 0) return { link };
  const ports = hostPort.slice(colon + 1);
  const first = /[,-]/.test(ports) ? firstPortOfList(ports) : null;
  // A malformed list stays as is, so URL() refuses the link like before.
  if (first === null) return { link };
  const portStart = authorityStart + hostStart + colon + 1;
  return {
    link:
      link.slice(0, portStart) +
      String(first) +
      link.slice(portStart + ports.length),
    ports,
  };
}

/** Gecko obfs pads packets to `minPacketSize`-`maxPacketSize` bytes. */
function parseGeckoPacketSize(params: URLSearchParams): string | undefined {
  const min = (params.get('minPacketSize') ?? '').trim();
  const max = (params.get('maxPacketSize') ?? '').trim();
  if (!/^\d+$/.test(min) || !/^\d+$/.test(max)) return undefined;
  const from = Number(min);
  const to = Number(max);
  // Bounds of Xray's salamander `packetSize`.
  return from >= 1 && from <= to && to <= 2048 ? `${from}-${to}` : undefined;
}

/** Xray `Bandwidth` units, in Mbit/s (powers of 1024). */
const BANDWIDTH_UNIT_MBPS: Record<string, number> = {
  k: 1 / 1024,
  m: 1,
  g: 1024,
};

/**
 * Link speed in Mbit/s. The official URI has none; s-ui, sublinkX and
 * Hiddify write `upmbps`/`downmbps`, mihomo `up`/`down`. A bare number is
 * Mbit/s there; `100 mbps`, `1g` and other Xray units are read too.
 */
function parseHysteriaMbps(
  params: URLSearchParams,
  names: readonly string[],
): number | undefined {
  const raw = names
    .map((name) => (params.get(name) ?? '').trim())
    .find((value) => value !== '');
  if (!raw) return undefined;
  const match = /^(\d+(?:\.\d+)?|\.\d+)\s*(?:([kmg])(?:b|bps)?)?$/i.exec(raw);
  if (!match) return undefined;
  const unit = (match[2] ?? 'm').toLowerCase();
  const mbps = Number(match[1]) * BANDWIDTH_UNIT_MBPS[unit]!;
  // 0 means "not declared" (BBR); Xray would refuse a too small rate.
  return isBrutalMbps(mbps) ? mbps : undefined;
}

/**
 * Official Hysteria 2 URI: hy2:// / hysteria2://
 * https://hysteria.network/docs/developers/URI-Scheme/
 */
function parseHysteria2Link(link: string): VlessConfig | null {
  try {
    const normalizedLink = normalizeLinkForParsing(link);
    // URL() does not recognize hy2: — normalize to hysteria2: for parsing.
    const split = splitHysteria2Ports(
      normalizedLink.replace(/^hy2:/i, 'hysteria2:'),
    );
    const parsedUrl = new URL(split.link);
    if (parsedUrl.protocol !== 'hysteria2:') return null;

    const auth = safeDecodeComponent(parsedUrl.username || '');
    const idHost = parsedUrl.hostname || '';
    const address = unbracketIpv6(idHost);
    const port = parsedUrl.port ? Number(parsedUrl.port) : 443;
    if (
      !auth ||
      !address ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      return null;
    }

    const name = parsedUrl.hash
      ? safeDecodeComponent(parsedUrl.hash.substring(1)) || 'Hysteria Server'
      : 'Hysteria Server';
    const params = parsedUrl.searchParams;
    const allowInsecure =
      isTruthyQueryParam(params.get('insecure')) ||
      isTruthyQueryParam(params.get('allowInsecure'));
    const obfs = params.get('obfs') ?? undefined;
    const obfsPassword = params.get('obfs-password') ?? undefined;
    const sni = params.get('sni') ?? undefined;
    const fp = params.get('fp') ?? undefined;
    const echConfigList = params.get('ech') ?? undefined;
    const pinnedPeerCertSha256 =
      params.get('pinSHA256') ??
      params.get('pinnedPeerCertSha256') ??
      params.get('pcs') ??
      undefined;
    const packetSize =
      obfs?.toLowerCase() === 'gecko'
        ? parseGeckoPacketSize(params)
        : undefined;
    const upMbps = parseHysteriaMbps(params, ['upmbps', 'up']);
    const downMbps = parseHysteriaMbps(params, ['downmbps', 'down']);

    let finalmask = parseFinalmaskParam(params);
    const mport = params.get('mport') ?? '';
    if (split.ports) {
      // The official client hops to a new local socket and server port every
      // 30 s, Xray's default interval.
      finalmask = withUdpHop(finalmask, {
        mode: 'intervalLocal,intervalRemote',
        remotePorts: split.ports,
      });
    } else if (firstPortOfList(mport) !== null) {
      // v2rayN / 3x-ui extension.
      finalmask = withUdpHop(finalmask, {
        mode: 'intervalremote',
        interval: '5-10',
        remotePorts: mport,
      });
    }

    return {
      // Hop ports and gecko sizes stay out of the id, like the masks.
      uuid: createStableServerId(
        createHashedIdentityToken('hy2', auth, idHost, port),
        idHost,
        port,
        [
          'hysteria',
          sni,
          fp,
          obfs,
          obfsPassword,
          echConfigList,
          pinnedPeerCertSha256,
          String(allowInsecure),
        ],
      ),
      address,
      port,
      name,
      protocol: 'hysteria',
      password: auth,
      hysteriaAuth: auth,
      type: 'hysteria',
      security: 'tls',
      sni,
      fp,
      allowInsecure,
      pinnedPeerCertSha256,
      verifyPeerCertByName:
        params.get('verifyPeerCertByName') ?? params.get('vcn') ?? undefined,
      echConfigList,
      hysteriaObfs:
        obfs || obfsPassword
          ? {
              type: obfs,
              password: obfsPassword,
              ...(packetSize ? { packetSize } : {}),
            }
          : undefined,
      // Client tuning, so out of the id: a new speed keeps it selected.
      ...(upMbps !== undefined ? { hysteriaUpMbps: upMbps } : {}),
      ...(downMbps !== undefined ? { hysteriaDownMbps: downMbps } : {}),
      finalmask,
    };
  } catch {
    logger.error('SubscriptionService', 'Error parsing Hysteria2 link', {
      link: redactUrl(link),
    });
    return null;
  }
}

function parseShadowsocksCredentials(
  normalizedLink: string,
  parsedUrl: URL,
): { method: string; password: string; address: string; port: number } | null {
  const address = parsedUrl.hostname || '';
  const port = Number(parsedUrl.port);
  const encodedUserInfo = safeDecodeComponent(
    parsedUrl.password
      ? `${parsedUrl.username}:${parsedUrl.password}`
      : parsedUrl.username || '',
  );
  const decodedUserInfo = decodeBase64Url(encodedUserInfo);
  const credentials =
    (decodedUserInfo ? parseMethodPassword(decodedUserInfo) : null) ??
    parseMethodPassword(encodedUserInfo);
  if (credentials && address && Number.isInteger(port)) {
    return { ...credentials, address, port };
  }

  const withoutSchemeAndFragment = normalizedLink
    .slice('ss://'.length)
    .split('#', 1)[0]!
    .split('?', 1)[0]!;
  const decodedFull = decodeBase64Url(withoutSchemeAndFragment);
  if (!decodedFull) return null;
  const atIndex = decodedFull.lastIndexOf('@');
  if (atIndex <= 0) return null;
  const decodedCredentials = parseMethodPassword(decodedFull.slice(0, atIndex));
  if (!decodedCredentials) return null;
  const endpoint = decodedFull.slice(atIndex + 1);
  const endpointUrl = new URL(`ss://${endpoint}`);
  const decodedPort = Number(endpointUrl.port);
  return {
    ...decodedCredentials,
    address: endpointUrl.hostname || '',
    port: decodedPort,
  };
}

function parseShadowsocksLink(link: string): VlessConfig | null {
  try {
    const normalizedLink = normalizeLinkForParsing(link);
    const parsedUrl = new URL(normalizedLink);
    if (parsedUrl.protocol !== 'ss:') return null;

    const parsed = parseShadowsocksCredentials(normalizedLink, parsedUrl);
    if (
      !parsed ||
      !parsed.method ||
      !parsed.password ||
      !parsed.address ||
      !Number.isInteger(parsed.port) ||
      parsed.port < 1 ||
      parsed.port > 65535
    ) {
      return null;
    }

    const name = parsedUrl.hash
      ? safeDecodeComponent(parsedUrl.hash.substring(1)) || 'Shadowsocks Server'
      : 'Shadowsocks Server';
    const params = parsedUrl.searchParams;
    const plugin = params.get('plugin') ?? '';
    const pluginName = plugin.split(';', 1)[0]!.trim().toLowerCase();
    const pluginParams = parsePluginParams(plugin);
    // SIP003 plugins run beside the client; Xray can stand in only for
    // v2ray-plugin's WebSocket mode (its default). obfs-local, kcptun and the
    // QUIC/Hysteria2 modes would leave a config that never connects.
    const pluginMode = (pluginParams.get('mode') || 'websocket')
      .trim()
      .toLowerCase();
    const isV2rayPlugin =
      pluginName === 'v2ray-plugin' || pluginName === 'xray-plugin';
    if (pluginName && !(isV2rayPlugin && pluginMode === 'websocket')) {
      logger.warn('SubscriptionService', 'Skipping Shadowsocks link', {
        reason: 'unsupported plugin',
        plugin: pluginName,
        mode: isV2rayPlugin ? pluginMode : undefined,
      });
      return null;
    }
    const mode = (params.get('type') || '').toLowerCase().trim();
    const isWebSocket = isV2rayPlugin || mode === 'websocket' || mode === 'ws';
    const host = pluginParams.get('host') || params.get('host') || undefined;
    const path = pluginParams.get('path') || params.get('path') || undefined;
    const sni = pluginParams.get('sni') || params.get('sni') || host;
    const wsMaxEarlyData =
      parseOptionalIntegerQueryParam(pluginParams.get('ed') ?? null) ??
      parseOptionalIntegerQueryParam(params.get('ed'));
    const allowInsecure =
      isTruthyQueryParam(pluginParams.get('skip-cert-verify') ?? null) ||
      isTruthyQueryParam(params.get('insecure')) ||
      isTruthyQueryParam(params.get('allowInsecure'));
    const security =
      pluginParams.has('tls') || params.get('security') === 'tls'
        ? 'tls'
        : 'none';
    const type = isWebSocket ? 'ws' : 'tcp';

    const uuid = createStableServerId(
      createHashedIdentityToken(
        'ss',
        `${parsed.method}:${parsed.password}`,
        parsed.address,
        parsed.port,
      ),
      parsed.address,
      parsed.port,
      [
        parsed.method,
        type,
        security,
        sni,
        host,
        path,
        wsMaxEarlyData === undefined ? undefined : String(wsMaxEarlyData),
        String(allowInsecure),
        params.get('plugin') ?? undefined,
      ],
    );

    return {
      uuid,
      address: unbracketIpv6(parsed.address),
      port: parsed.port,
      name,
      protocol: 'shadowsocks',
      method: parsed.method,
      password: parsed.password,
      type,
      security,
      sni,
      host,
      path,
      wsMaxEarlyData,
      allowInsecure,
      pinnedPeerCertSha256: params.get('pinnedPeerCertSha256') ?? undefined,
      verifyPeerCertByName: params.get('verifyPeerCertByName') ?? undefined,
      finalmask: parseFinalmaskParam(params),
    };
  } catch {
    logger.error('SubscriptionService', 'Error parsing Shadowsocks link', {
      link: redactUrl(link),
    });
    return null;
  }
}

interface LinkParts {
  /** Still percent-encoded; may be base64 with a raw `/` in it. */
  userinfo: string;
  /** Bracketed for IPv6, as the link writes it. */
  host: string;
  port: number | null;
  params: URLSearchParams;
  name: string;
}

/**
 * Splits `scheme://userinfo@host:port/?query#name` by hand: URL() would end
 * the authority at a `/` inside a base64 key or login, which WireGuard keys
 * and v2rayN's SOCKS links often carry unescaped.
 */
function splitLink(link: string): LinkParts | null {
  const start = link.indexOf('://');
  if (start < 0) return null;
  let rest = link.slice(start + 3);
  const hashAt = rest.indexOf('#');
  const name = hashAt >= 0 ? safeDecodeComponent(rest.slice(hashAt + 1)) : '';
  if (hashAt >= 0) rest = rest.slice(0, hashAt);
  const queryAt = rest.indexOf('?');
  const query = queryAt >= 0 ? rest.slice(queryAt + 1) : '';
  let authority = queryAt >= 0 ? rest.slice(0, queryAt) : rest;
  authority = authority.replace(/\/+$/, '');
  const at = authority.lastIndexOf('@');
  const userinfo = at >= 0 ? authority.slice(0, at) : '';
  const hostPort = authority.slice(at + 1);
  let host = hostPort;
  let portText = '';
  if (hostPort.startsWith('[')) {
    const close = hostPort.indexOf(']');
    if (close < 0) return null;
    host = hostPort.slice(0, close + 1);
    portText = hostPort.slice(close + 1).replace(/^:/, '');
  } else {
    const colon = hostPort.lastIndexOf(':');
    if (colon >= 0) {
      host = hostPort.slice(0, colon);
      portText = hostPort.slice(colon + 1);
    }
  }
  if (!host || (portText !== '' && !/^\d+$/.test(portText))) return null;
  const port = portText === '' ? null : Number(portText);
  if (port !== null && (port < 1 || port > 65535)) return null;
  return {
    userinfo,
    host,
    port,
    // A `+` is part of a base64 key here, not a space.
    params: new URLSearchParams(query.replace(/\+/g, '%2B')),
    name,
  };
}

/** The first of several spellings panels use for one query parameter. */
function firstParam(params: URLSearchParams, ...names: string[]): string {
  const byName = new Map<string, string>();
  for (const [key, value] of params) {
    const lower = key.toLowerCase().replace(/[-_]/g, '');
    if (!byName.has(lower)) byName.set(lower, value.trim());
  }
  for (const name of names) {
    const value = byName.get(name.toLowerCase().replace(/[-_]/g, ''));
    if (value) return value;
  }
  return '';
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/** v2rayN's `vmess://` payload: base64 of a JSON object. */
function decodeVmessJson(body: string): Record<string, unknown> | null {
  const decoded = decodeBase64Url(body.split('#', 1)[0]!.trim());
  if (!decoded) return null;
  try {
    const parsed = JSON.parse(decoded) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const XHTTP_MODES = ['auto', 'packet-up', 'stream-up', 'stream-one'];

/**
 * v2rayN's VMess JSON in share-link standard parameters, so one parser reads
 * both forms. Its `type` is the header type of RAW and mKCP, the mode of gRPC
 * and XHTTP; `path` is gRPC's serviceName and mKCP's seed.
 * @see https://github.com/2dust/v2rayN/wiki/Description-of-VMess-share-link
 */
function vmessJsonToParams(json: Record<string, unknown>): URLSearchParams {
  const text = (value: unknown): string =>
    typeof value === 'string'
      ? value.trim()
      : typeof value === 'number'
        ? String(value)
        : '';
  const params = new URLSearchParams();
  const set = (key: string, value: unknown): void => {
    const v = text(value);
    if (v) params.set(key, v);
  };
  const network = (text(json.net) || 'tcp').toLowerCase();
  const kind = text(json.type).toLowerCase();
  params.set('type', network);
  const tls = text(json.tls).toLowerCase();
  if (tls && tls !== 'none') params.set('security', tls);
  set('sni', json.sni);
  set('fp', json.fp);
  set('alpn', json.alpn);
  set('pbk', json.pbk);
  set('sid', json.sid);
  set('spx', json.spx);
  set('insecure', json.insecure ?? json.allowInsecure);
  set('encryption', json.scy);
  switch (network) {
    case 'grpc':
      set('serviceName', json.path);
      set('authority', json.host);
      if (kind === 'multi') params.set('mode', 'multi');
      break;
    case 'kcp':
    case 'mkcp':
      if (kind && kind !== 'none') params.set('headerType', kind);
      set('seed', json.path);
      break;
    case 'xhttp':
    case 'splithttp':
      set('host', json.host);
      set('path', json.path);
      if (XHTTP_MODES.includes(kind)) params.set('mode', kind);
      break;
    default:
      set('host', json.host);
      set('path', json.path);
      if (kind === 'http') params.set('headerType', 'http');
  }
  return params;
}

/**
 * VMess in v2rayN's base64 JSON form, or in the share-link standard's
 * `vmess://uuid@host:port?…` with the VMess security in `encryption`.
 * @see https://github.com/XTLS/Xray-core/discussions/716
 */
function parseVmessLink(link: string): VlessConfig | null {
  try {
    const normalizedLink = normalizeLinkForParsing(link);
    const body = normalizedLink.slice('vmess://'.length);
    const json = decodeVmessJson(body);
    let id: string;
    let idHost: string;
    let port: number;
    let name: string;
    let params: URLSearchParams;
    if (json) {
      id = String(json.id ?? '').trim();
      const add = String(json.add ?? '').trim();
      idHost = add.includes(':') && !add.startsWith('[') ? `[${add}]` : add;
      port = Number(json.port);
      name = String(json.ps ?? '').trim();
      params = vmessJsonToParams(json);
    } else {
      const parts = splitLink(normalizedLink);
      if (!parts) return null;
      id = safeDecodeComponent(parts.userinfo);
      idHost = parts.host;
      port = parts.port ?? 443;
      name = parts.name;
      params = parts.params;
    }
    const address = unbracketIpv6(idHost);
    if (
      !id ||
      !address ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      return null;
    }

    const stream = parseLinkStreamParams(params, 'none');
    if (!stream) return null;
    const vmessSecurity = (params.get('encryption') || 'auto').toLowerCase();
    const uuid = createStableServerId(id, idHost, port, [
      'vmess',
      stream.type,
      stream.security,
      stream.sni,
      stream.fp,
      stream.pbk,
      stream.sid,
      stream.path,
      stream.host,
      stream.serviceName,
      stream.mode,
      vmessSecurity,
      String(stream.allowInsecure),
    ]);
    return {
      ...stream,
      uuid,
      userId: id,
      address,
      port,
      name: name || 'VMess Server',
      protocol: 'vmess',
      vmessSecurity: vmessSecurity as VlessConfig['vmessSecurity'],
    };
  } catch {
    // The base64 payload is the credential; there is no host to show.
    logger.error('SubscriptionService', 'Error parsing VMess link');
    return null;
  }
}

/** `reserved` as `1,2,3`, or as the base64 of those three bytes. */
function parseWireGuardReserved(value: string): number[] | undefined {
  if (!value) return undefined;
  if (/^\d{1,3}(?:\s*,\s*\d{1,3}){2}$/.test(value)) {
    const bytes = value.split(',').map((item) => Number(item.trim()));
    return bytes.every((byte) => byte <= 255) ? bytes : undefined;
  }
  const decoded = Buffer.from(
    value.replace(/-/g, '+').replace(/_/g, '/'),
    'base64',
  );
  return decoded.length === 3 ? [...decoded] : undefined;
}

/**
 * WireGuard in the form v2rayN, NekoBox and Hiddify share:
 * `wireguard://<private key>@host:port?publickey=…&address=…&reserved=…&mtu=…`.
 * Panels spell the parameters differently (`public_key`, `ip`, `psk`), so
 * those are read as well.
 */
function parseWireGuardLink(link: string): VlessConfig | null {
  try {
    const parts = splitLink(normalizeLinkForParsing(link));
    if (!parts) return null;
    const { params } = parts;
    const secretKey =
      safeDecodeComponent(parts.userinfo) ||
      firstParam(params, 'privatekey', 'secretkey');
    const publicKey = firstParam(params, 'publickey', 'peerpublickey');
    const wgAddress = splitList(
      firstParam(params, 'address', 'ip', 'localaddress'),
    );
    const port = parts.port ?? 51820;
    const address = unbracketIpv6(parts.host);
    if (!secretKey || !publicKey || !address) return null;
    if (wgAddress.length === 0) {
      logger.warn('SubscriptionService', 'Skipping WireGuard link', {
        reason: 'no tunnel address',
      });
      return null;
    }

    const mtu = parseOptionalIntegerQueryParam(firstParam(params, 'mtu'));
    const keepAlive = parseOptionalIntegerQueryParam(
      firstParam(params, 'keepalive', 'persistentkeepalive'),
    );
    const preSharedKey = firstParam(params, 'presharedkey', 'psk') || undefined;
    const allowedIPs = splitList(firstParam(params, 'allowedips'));
    const reserved = parseWireGuardReserved(firstParam(params, 'reserved'));
    const peer = {
      endpoint: `${parts.host}:${port}`,
      publicKey,
      ...(preSharedKey ? { preSharedKey } : {}),
      ...(keepAlive !== undefined ? { keepAlive } : {}),
      ...(allowedIPs.length > 0 ? { allowedIPs } : {}),
    };
    const uuid = createStableServerId(
      createHashedIdentityToken('wg', secretKey, parts.host, port),
      parts.host,
      port,
      [publicKey, wgAddress.join(','), reserved?.join(','), String(mtu ?? '')],
    );
    return {
      uuid,
      address,
      port,
      name: parts.name || 'WireGuard Server',
      protocol: 'wireguard',
      wgSecretKey: secretKey,
      wgAddress,
      wgPeers: [peer],
      ...(mtu !== undefined ? { wgMtu: mtu } : {}),
      ...(reserved ? { wgReserved: reserved } : {}),
    };
  } catch {
    // Not redactUrl(): URL() would take a key with a raw `/` for the host.
    logger.error('SubscriptionService', 'Error parsing WireGuard link');
    return null;
  }
}

/** `user:pass`, percent-encoded or (v2rayN) base64; empty for no login. */
function parseProxyLogin(userinfo: string): { user: string; pass: string } {
  const plain = safeDecodeComponent(userinfo);
  if (!plain) return { user: '', pass: '' };
  // Base64 has no `:`, so a login with one is already plain text.
  const decoded = plain.includes(':') ? null : decodeBase64Url(plain);
  const login =
    decoded && decoded.includes(':') && !decoded.includes('�')
      ? decoded
      : plain;
  const colon = login.indexOf(':');
  if (colon < 0) return { user: login, pass: '' };
  return { user: login.slice(0, colon), pass: login.slice(colon + 1) };
}

/**
 * A SOCKS5 proxy: `socks://` as v2rayN writes it (the login in base64) and
 * `socks5://user:pass@host:port` as most other clients do.
 */
function parseSocksLink(link: string): VlessConfig | null {
  try {
    const parts = splitLink(normalizeLinkForParsing(link));
    if (!parts) return null;
    const address = unbracketIpv6(parts.host);
    const port = parts.port ?? 1080;
    if (!address) return null;
    const { user, pass } = parseProxyLogin(parts.userinfo);
    const uuid = createStableServerId(
      createHashedIdentityToken('sk', `${user}:${pass}`, parts.host, port),
      parts.host,
      port,
      ['socks'],
    );
    return {
      uuid,
      address,
      port,
      name: parts.name || 'SOCKS Server',
      protocol: 'socks',
      ...(user ? { username: user, password: pass } : {}),
    };
  } catch {
    // Not redactUrl(): URL() would take a base64 login with a `/` for the host.
    logger.error('SubscriptionService', 'Error parsing SOCKS link');
    return null;
  }
}

/**
 * An HTTP proxy, `http://user:pass@host:port#name`, or over TLS with
 * `https://`. v2rayN writes the login in base64, as for SOCKS.
 */
function parseHttpProxyLink(link: string): VlessConfig | null {
  try {
    const parts = httpProxyParts(link);
    if (!parts || parts.port === null) return null;
    const address = unbracketIpv6(parts.host);
    if (!address) return null;
    const tls = linkScheme(link) === 'https';
    const { user, pass } = parseProxyLogin(parts.userinfo);
    const uuid = createStableServerId(
      createHashedIdentityToken(
        'hp',
        `${user}:${pass}`,
        parts.host,
        parts.port,
      ),
      parts.host,
      parts.port,
      ['http', tls ? 'tls' : 'none'],
    );
    return {
      uuid,
      address,
      port: parts.port,
      name: parts.name || (tls ? 'HTTPS Proxy' : 'HTTP Proxy'),
      protocol: 'http',
      ...(user ? { username: user, password: pass } : {}),
      ...(tls ? { security: 'tls' as const, sni: address } : {}),
    };
  } catch {
    // Not redactUrl(): URL() would take a base64 login with a `/` for the host.
    logger.error('SubscriptionService', 'Error parsing HTTP proxy link');
    return null;
  }
}

function parseLink(link: string, identitySalt?: string): VlessConfig | null {
  switch (linkScheme(link)) {
    case 'vless':
      return parseVlessLink(link, identitySalt);
    case 'vmess':
      return parseVmessLink(link);
    case 'trojan':
      return parseTrojanLink(link);
    case 'ss':
      return parseShadowsocksLink(link);
    case 'hy2':
    case 'hysteria2':
      return parseHysteria2Link(link);
    case 'wireguard':
    case 'wg':
      return parseWireGuardLink(link);
    case 'socks':
    case 'socks5':
    case 'socks5h':
      return parseSocksLink(link);
    case 'http':
    case 'https':
      return parseHttpProxyLink(link);
    default:
      return null;
  }
}

export function parseDirectLinksFromText(input: string): VlessConfig[] {
  const candidates = extractSupportedLinks(input);
  if (candidates.length === 0) {
    return [];
  }

  const configs: VlessConfig[] = [];
  for (const line of candidates) {
    const config = parseLink(line);
    // Kept as given, so "copy link" returns what the provider sent.
    if (config) {
      configs.push({ ...config, shareLink: normalizeLinkForParsing(line) });
    }
  }
  return configs;
}
