import net from 'net';
import tls from 'tls';
import http from 'http';
import { logger } from './LoggerService';

export async function probeTcpPort(
  port: number,
  host: string = '127.0.0.1',
  timeoutMs: number = 1500,
  signal?: AbortSignal,
  localAddress?: string,
): Promise<boolean> {
  if (signal?.aborted) {
    return false;
  }
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port, localAddress });
    let settled = false;

    const onAbort = () => finish(false);

    const finish = (result: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(result);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
  });
}

/**
 * Attempts a TLS handshake to the given host:port with the specified SNI.
 * Returns true if the handshake succeeds (certificate validity is not checked).
 * Useful for detecting broken TLS/Reality configs that pass raw TCP ping but fail in practice.
 */
export async function probeTlsHandshake(
  host: string,
  port: number,
  sni: string,
  timeoutMs: number = 4000,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) {
    return false;
  }
  return new Promise((resolve) => {
    let settled = false;
    const normalizedSni = sni.trim();
    const connectOptions: tls.ConnectionOptions = {
      host,
      port,
      rejectUnauthorized: false,
      enableTrace: false,
    };
    if (normalizedSni && net.isIP(normalizedSni) === 0) {
      connectOptions.servername = normalizedSni;
    }

    const onAbort = () => finish(false);

    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      resolve(result);
    };

    const socket = tls.connect(connectOptions);

    signal?.addEventListener('abort', onAbort, { once: true });
    socket.setTimeout(timeoutMs);
    socket.once('secureConnect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
    socket.once('close', () => finish(false));
  });
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

/** Plain-HTTP (port 80) hosts the tunnel and host-connectivity probes hit. */
export const CONNECTIVITY_TARGETS: readonly { host: string; path: string }[] = [
  { host: 'connectivitycheck.gstatic.com', path: '/generate_204' },
  { host: '1.1.1.1', path: '/' },
  { host: 'captive.apple.com', path: '/hotspot-detect.html' },
  // Windows NCSI-style plain HTTP; improves odds when Google/Cloudflare are flaky.
  { host: 'www.msftncsi.com', path: '/ncsi.txt' },
];

interface TargetResult {
  target: string;
  durationMs: number;
  status?: number;
  errorCode?: string;
}

function probeHttpThroughProxyOnce(
  proxyPort: number,
  proxyHost: string,
  timeoutMs: number,
  targetHost: string,
  targetPath: string,
  signal: AbortSignal,
  headers: Record<string, string> = {},
): Promise<TargetResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (status?: number, errorCode?: string) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve({
        target: targetHost,
        durationMs: Date.now() - started,
        status,
        errorCode,
      });
    };
    const onAbort = () => {
      finish(undefined, 'ABORTED');
      req.destroy();
    };
    const req = http.request({
      host: proxyHost,
      port: proxyPort,
      path: `http://${targetHost}${targetPath}`,
      method: 'GET',
      headers: {
        ...headers,
        Host: targetHost,
        'User-Agent': 'Mozilla/5.0',
        Connection: 'close',
      },
    });

    signal.addEventListener('abort', onAbort, { once: true });
    req.setTimeout(timeoutMs, () => {
      finish(undefined, 'TIMEOUT');
      req.destroy();
    });
    req.once('response', (res) => {
      res.resume();
      finish(res.statusCode || 0);
    });
    req.once('error', (err: NodeJS.ErrnoException) => {
      // Only a short system error code may cross the diagnostics boundary.
      // Messages, request headers and response bodies can contain secrets.
      finish(
        undefined,
        err.code && /^[A-Z0-9_]{1,48}$/.test(err.code)
          ? err.code
          : 'REQUEST_ERROR',
      );
    });
    req.end();
  });
}

async function probeHttpThroughProxyAny(
  proxyPort: number,
  proxyHost: string,
  timeoutMs: number,
  attempt: number,
  attempts: number,
  stage: string,
  signal?: AbortSignal,
  headers?: Record<string, string>,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const round = new AbortController();
  const onAbort = () => round.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const results: TargetResult[] = [];
  let ok = false;
  try {
    await Promise.all(
      CONNECTIVITY_TARGETS.map(async ({ host, path }) => {
        const result = await probeHttpThroughProxyOnce(
          proxyPort,
          proxyHost,
          timeoutMs,
          host,
          path,
          round.signal,
          headers,
        );
        if (result.errorCode === 'ABORTED') return;
        results.push(result);
        if (result.status && result.status >= 200 && result.status < 400) {
          ok = true;
          // Don't leave earlier rounds running during a restart.
          round.abort();
        }
      }),
    );
    if (signal?.aborted) return false;
    const detail = { stage, attempt, attempts, timeoutMs, results };
    if (!ok) logger.warn('TunnelProbe', 'HTTP check failed', detail);
    else if (stage !== 'periodic' || attempt > 1)
      logger.info('TunnelProbe', 'HTTP check passed', detail);
    else logger.debug('TunnelProbe', 'HTTP check passed', detail);
    return ok;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    round.abort();
  }
}

/** Race public HTTP connectivity targets through the local proxy. Any 2xx/3xx succeeds. */
export async function probeHttpThroughProxy(
  proxyPort: number,
  proxyHost: string = '127.0.0.1',
  timeoutMs: number = 10000,
  attempts: number = 3,
  gapMs: number = 350,
  signal?: AbortSignal,
  headers?: Record<string, string>,
  stage: 'periodic' | 'recheck' | 'validation' = 'periodic',
): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (signal?.aborted) {
      return false;
    }
    if (
      await probeHttpThroughProxyAny(
        proxyPort,
        proxyHost,
        timeoutMs,
        i + 1,
        attempts,
        stage,
        signal,
        headers,
      )
    ) {
      return true;
    }
    if (i < attempts - 1) {
      if (signal?.aborted) {
        return false;
      }
      await sleep(gapMs);
    }
  }
  return false;
}

function probeDirectHttpOnce(
  targetHost: string,
  targetPath: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;

    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request({
      host: targetHost,
      port: 80,
      path: targetPath,
      method: 'GET',
      headers: {
        Host: targetHost,
        'User-Agent': 'Mozilla/5.0',
        Connection: 'close',
      },
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(false);
    });

    req.once('response', (res) => {
      res.resume();
      const status = res.statusCode || 0;
      finish(status >= 100 && status < 600);
    });

    req.once('error', () => finish(false));
    req.end();
  });
}

/**
 * Raw IPs: in TUN mode the OS resolver itself goes through the tunnel.
 * Different providers and ports, so one filtered destination does not read
 * as the whole uplink being down.
 */
export const HOST_UPLINK_TARGETS: readonly { host: string; port: number }[] = [
  { host: '1.1.1.1', port: 443 },
  { host: '8.8.8.8', port: 443 },
  { host: '77.88.8.8', port: 53 },
];

/**
 * TCP handshake from each given local address to HOST_UPLINK_TARGETS; true
 * once any of them connects. Windows sends with the strong host model: a
 * socket bound to a physical adapter's address is routed over that adapter
 * only, past TUN's default route.
 */
export function probeInternetFromLocalAddresses(
  localAddresses: readonly string[],
  timeoutMs: number = 3000,
): Promise<boolean> {
  const probes = localAddresses.flatMap((localAddress) =>
    HOST_UPLINK_TARGETS.map((target) =>
      probeTcpPort(
        target.port,
        target.host,
        timeoutMs,
        undefined,
        localAddress,
      ),
    ),
  );
  if (probes.length === 0) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let pending = probes.length;
    for (const probe of probes) {
      void probe.then((ok) => {
        if (ok) {
          resolve(true);
        } else if (--pending === 0) {
          resolve(false);
        }
      });
    }
  });
}

export function probeDirectInternetConnectivity(
  timeoutMs: number = 2500,
): Promise<boolean> {
  return new Promise((resolve) => {
    let pending = CONNECTIVITY_TARGETS.length;
    let resolved = false;

    for (const target of CONNECTIVITY_TARGETS) {
      probeDirectHttpOnce(target.host, target.path, timeoutMs).then((res) => {
        if (resolved) return;
        if (res) {
          resolved = true;
          resolve(true);
        } else {
          pending--;
          if (pending === 0) resolve(false);
        }
      });
    }
  });
}
