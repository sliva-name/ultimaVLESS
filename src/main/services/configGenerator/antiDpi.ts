import type { PerformanceSettings, TlsFragmentMode } from '@/shared/types';
import { addUdpMasks, hasUdpMask } from './outboundCompat';

type Node = Record<string, unknown>;

/** Chunk length (bytes) and pause (ms) of each `fragment` mode. */
const TLS_FRAGMENT: Record<
  Exclude<TlsFragmentMode, 'off'>,
  { length: string; delay: string }
> = {
  standard: { length: '100-200', delay: '10-20' },
  strong: { length: '10-30', delay: '2-8' },
};

/** 10–20 random bytes, 10–16 ms before the first real packet. */
const UDP_NOISE = {
  type: 'noise',
  settings: { noise: [{ rand: '10-20', delay: '10-16' }] },
};

const TCP_METHODS = new Set([
  'raw',
  'tcp',
  'websocket',
  'ws',
  'httpupgrade',
  'grpc',
  'xhttp',
  'splithttp',
]);
const UDP_METHODS = new Set(['hysteria', 'mkcp', 'kcp']);

function asNode(value: unknown): Node | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Node)
    : undefined;
}

function maskType(mask: unknown): string {
  const type = asNode(mask)?.type;
  return typeof type === 'string' ? type.toLowerCase() : '';
}

/** Whether the stream goes over TCP or UDP; undefined for anything else. */
function streamCarrier(stream: Node): 'tcp' | 'udp' | undefined {
  const method = String(stream.method ?? stream.network ?? 'raw').toLowerCase();
  if (UDP_METHODS.has(method)) return 'udp';
  if (!TCP_METHODS.has(method)) return undefined;
  // XHTTP takes HTTP/3, so QUIC, from an `["h3"]` ALPN.
  const alpn = asNode(stream.tlsSettings)?.alpn;
  const isH3 =
    (method === 'xhttp' || method === 'splithttp') &&
    Array.isArray(alpn) &&
    alpn.length === 1 &&
    alpn[0] === 'h3';
  return isH3 ? 'udp' : 'tcp';
}

/**
 * This device's anti-DPI settings on one proxy stream: a TLS ClientHello
 * `fragment` over TCP with TLS or REALITY, `noise` before UDP. A mask of the
 * same type the server already sends in its finalmask wins; a malformed
 * finalmask is left for Xray to report.
 * @see https://xtls.github.io/config/transports/finalmask.html
 */
export function applyAntiDpiMasks(
  stream: Node,
  perf: Pick<PerformanceSettings, 'tlsFragment' | 'udpNoise'>,
): void {
  const carrier = streamCarrier(stream);
  const security = String(stream.security ?? 'none');
  const wantsFragment =
    perf.tlsFragment !== 'off' &&
    carrier === 'tcp' &&
    (security === 'tls' || security === 'reality');
  const wantsNoise = perf.udpNoise && carrier === 'udp';
  if (!wantsFragment && !wantsNoise) return;

  if (stream.finalmask !== undefined && !asNode(stream.finalmask)) return;
  const finalmask: Node = asNode(stream.finalmask) ?? {};

  if (wantsFragment && perf.tlsFragment !== 'off') {
    if (finalmask.tcp !== undefined && !Array.isArray(finalmask.tcp)) return;
    const tcp = (finalmask.tcp as unknown[] | undefined) ?? [];
    if (!tcp.some((mask) => maskType(mask) === 'fragment')) {
      // Last, so right on the socket: the split must reach the wire as is.
      finalmask.tcp = [
        ...tcp,
        {
          type: 'fragment',
          settings: { packets: 'tlshello', ...TLS_FRAGMENT[perf.tlsFragment] },
        },
      ];
    }
  }

  if (wantsNoise && !hasUdpMask(finalmask, 'noise')) {
    if (finalmask.udp !== undefined && !Array.isArray(finalmask.udp)) return;
    addUdpMasks(finalmask, [structuredClone(UDP_NOISE)]);
  }

  stream.finalmask = finalmask;
}
