import { randomUUID } from 'node:crypto';
import { waitForRetry } from '@/main/domain/connection/abort';
import { createRequire } from 'node:module';
import path from 'node:path';
import { app } from 'electron';
import { getBinResourcesPath } from '@/main/utils/runtimePaths';
import type { XrayConfig } from '@/shared/xray-types';
import { logger } from './LoggerService';
import { DesktopKillSwitch, type RunGuard } from './DesktopKillSwitch';
import type { CoreTrafficProbeOptions } from './coreProbe';

interface NativeReply {
  state: 'running' | 'parked' | 'off';
  strict?: boolean;
  ip?: string;
  uploadBytes?: number;
  downloadBytes?: number;
}
type Request = (payload: Record<string, unknown>) => Promise<NativeReply>;

function endpointKey(address: string, port: string) {
  return (address.includes(':') ? '[' + address + ']' : address) + ':' + port;
}

function loadBridge(): Request | undefined {
  if (process.platform !== 'darwin' || !app.isPackaged) return;
  try {
    const bridge = createRequire(process.execPath)(
      path.join(getBinResourcesPath(), 'ultima-vpn.node'),
    ) as {
      available: boolean;
      request(json: string, reply: (response: string) => void): void;
    };
    if (!bridge.available) return;
    return (payload) =>
      new Promise((resolve, reject) => {
        bridge.request(JSON.stringify(payload), (raw) => {
          try {
            const result = JSON.parse(raw);
            if (result.error) reject(new Error(result.error));
            else resolve(result);
          } catch {
            reject(new Error('Invalid Network Extension reply'));
          }
        });
      });
  } catch {
    // Proxy distributions have no extension or privileged fallback.
    return undefined;
  }
}

// Network Extension supplies the packet interface, routing and DNS. Keep the
// provider's process free of local proxy listeners, gRPC and log file paths.
export function packetConfig(source: XrayConfig, strict: boolean): XrayConfig {
  const tun = source.inbounds?.find((i) => i.protocol === 'tun');
  if (!tun || !source.outbounds?.length || source.routing?.script) {
    throw new Error('Unsupported macOS VPN configuration');
  }
  return {
    inbounds: [
      {
        tag: 'tun-in',
        protocol: 'tun',
        port: 0,
        sniffing: tun.sniffing,
        settings: { name: 'utun', mtu: tun.settings?.mtu ?? 1400 },
      },
    ],
    outbounds: source.outbounds.map((o) => {
      // The native provider admits only blackhole for blocked tags.
      if (o.tag !== 'block' && !(strict && o.tag === 'direct')) return o;
      const firewall = o.settings?.firewall;
      const response =
        o.tag === 'block' && Array.isArray(firewall)
          ? firewall[0]?.reply
          : undefined;
      return {
        tag: o.tag,
        protocol: 'blackhole',
        settings: response ? { response } : {},
      };
    }),
    routing: source.routing,
    dns: source.dns,
    fakedns: source.fakedns,
    policy: source.policy,
    stats: {},
  };
}

export class MacVpnSession {
  private queue = Promise.resolve();
  private endpoint = '';
  private strict = false;
  private running = false;
  private watchdog?: NodeJS.Timeout;
  private revision = 0;
  private probing = false;
  private onLoss?: () => void;
  private mtu = () => 1400;
  readonly guard: DesktopKillSwitch;

  constructor(
    private readonly request: Request,
    marker = () => path.join(app.getPath('userData'), 'ne-session'),
  ) {
    this.guard = new DesktopKillSwitch(
      marker,
      this.command,
      async () => true,
      'macOS',
      undefined,
      (signal) => this.ensure(true, signal),
    );
  }

  configure(mtu: () => number, onLoss: () => void) {
    this.mtu = mtu;
    this.onLoss = onLoss;
  }

  get active() {
    return this.running;
  }

  private send(
    op: string,
    strict: boolean,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ) {
    const revision = this.revision;
    const task = this.queue.then(async () => {
      signal?.throwIfAborted();
      if (op === 'probe' && revision !== this.revision)
        throw new Error('Stale probe');
      const requestId = signal ? randomUUID() : undefined;
      const abort = () => {
        void this.request({ op: 'cancel', requestId }).catch(() => undefined);
      };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        const result = await this.request({
          op,
          strict,
          ...args,
          ...(requestId ? { requestId } : {}),
        });
        signal?.throwIfAborted();
        if (result.state !== 'off' && result.strict !== strict)
          throw new Error('VPN policy mismatch');
        return result;
      } finally {
        signal?.removeEventListener('abort', abort);
      }
    });
    // Start probes after earlier writes, but never block later control
    // messages on HTTPS. Both ends discard replies from old generations.
    if (op === 'probe') return task;
    this.queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private watch() {
    this.revision++;
    if (this.watchdog) return;
    this.watchdog = setInterval(() => {
      if (this.probing) return;
      this.probing = true;
      void this.check().finally(() => {
        this.probing = false;
      });
    }, 2500);
    this.watchdog.unref();
  }

  private unwatch() {
    this.revision++;
    clearInterval(this.watchdog);
    this.watchdog = undefined;
  }

  async recoverOrdinary() {
    if (!this.guard.status && !this.running) await this.send('cleanup', false);
  }

  private lost() {
    this.unwatch();
    this.running = false;
    this.endpoint = '';
    this.guard.invalidate();
    this.onLoss?.();
  }

  private async ensure(strict: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (strict && this.running && !this.strict) await this.release(false);
    this.unwatch();
    this.endpoint = '';
    const reply = await this.send(
      'ensure',
      strict,
      { mtu: this.mtu() },
      signal,
    );
    if (reply.state !== 'parked')
      throw new Error('macOS failed to retain the VPN routes');
    this.strict = strict;
    this.running = false;
    this.watch();
  }

  private async release(strict: boolean) {
    this.unwatch();
    try {
      const result = await this.send('release', strict);
      if (result.state !== 'off') throw new Error('macOS did not stop the VPN');
    } catch (error) {
      this.lost();
      throw error;
    }
    this.endpoint = '';
    this.strict = this.running = false;
  }

  private readonly command: RunGuard = async (op, ...args) => {
    const [address, port] = args;
    switch (op) {
      case 'lock':
        await this.ensure(true);
        break;
      case 'resolve':
        return (
          (await this.send('resolve', true, { host: address, resolver: port }))
            .ip ?? ''
        );
      case 'allow':
        if (this.running || !this.strict) throw new Error('VPN is not parked');
        this.endpoint = endpointKey(address, port);
        break;
      case 'attach':
        if (
          !this.running ||
          !this.strict ||
          this.endpoint !== endpointKey(address, port) ||
          !(await this.check())
        )
          throw new Error('VPN failed to activate');
        break;
      case 'status': {
        let reply = await this.send('status', true);
        if (reply.state === 'off') {
          this.unwatch();
          this.running = this.strict = false;
          this.endpoint = '';
          return 'off';
        }
        // After a host crash there is no local owner for the old server.
        // Retain the VPN policy, but discard that transport before recovery.
        if (!this.running && reply.state === 'running')
          reply = await this.send('park', true);
        if (!this.running && reply.state !== 'parked') return 'unknown';
        if (reply.state !== 'parked' && reply.state !== 'running')
          return 'unknown';
        this.strict = true;
        this.running = reply.state === 'running';
        this.watch();
        return 'active';
      }
      case 'unlock':
      case 'request-unlock':
        await this.release(true);
        break;
    }
    return 'ok';
  };

  async start(source: XrayConfig, strict: boolean, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const config = packetConfig(source, strict);
    if (
      strict &&
      (!this.strict || !this.endpoint || this.guard.status !== 'active')
    )
      throw new Error('Kill Switch: macOS VPN is not locked');
    if (!strict && this.guard.status)
      throw new Error('Kill Switch: release protection first');
    this.revision++;
    try {
      if (!strict) await this.ensure(false, signal);
      const reply = await this.send(
        'replace',
        strict,
        {
          config,
          endpoint: this.endpoint,
        },
        signal,
      );
      if (reply.state !== 'running')
        throw new Error('VPN transport unavailable');
      this.running = true;
      this.watch();
    } catch (error) {
      if (strict) await this.park();
      else await this.release(false).catch(() => undefined);
      throw error;
    }
  }

  private async park() {
    this.revision++;
    try {
      const reply = await this.send('park', true);
      if (reply.state !== 'parked')
        throw new Error('VPN did not enter blocking mode');
      this.running = false;
      this.endpoint = '';
      this.watch();
    } catch (error) {
      this.lost();
      throw error;
    }
  }

  async stop() {
    if (this.strict) await this.park();
    else await this.release(false);
  }

  async check(): Promise<boolean> {
    const revision = this.revision;
    let stopped = false;
    try {
      const reply = await this.send('status', this.strict);
      if (revision !== this.revision) return false;
      if (reply.state === (this.running ? 'running' : 'parked')) return true;
      stopped =
        reply.state === 'off' || (this.strict && reply.state === 'parked');
    } catch {
      // A lost provider is a local failure, including when a health probe
      // notices it before the watchdog. Never attribute it to the server.
    }
    if (revision === this.revision) {
      // A timeout can leave the old transport alive. Queue cleanup before
      // notifying listeners, so a reconnect cannot overtake it. A strict
      // provider must retain its routes even when its status is unknown.
      if (!stopped) {
        void this.send(this.strict ? 'park' : 'cleanup', this.strict).catch(
          () => undefined,
        );
      }
      this.lost();
    }
    return false;
  }

  async probe(options: CoreTrafficProbeOptions) {
    const revision = this.revision;
    for (
      let i = 0;
      i < options.attempts && !options.signal?.aborted && this.running;
      i++
    ) {
      if (i && options.gapMs) {
        try {
          if (options.signal) await waitForRetry(options.gapMs, options.signal);
          else
            await new Promise((resolve) => setTimeout(resolve, options.gapMs));
        } catch {
          return false;
        }
      }
      if (revision !== this.revision || options.signal?.aborted) return false;
      const started = Date.now();
      const timeout = Math.max(100, Math.min(15000, options.timeoutMs));
      try {
        const signal = options.signal;
        const aborted = Promise.withResolvers<undefined>();
        const onAbort = () => aborted.resolve(undefined);
        signal?.addEventListener('abort', onAbort, { once: true });
        const reply = await Promise.race([
          this.send('probe', this.strict, { timeout }),
          aborted.promise,
        ]).finally(() => signal?.removeEventListener('abort', onAbort));
        if (!reply) return false;
        if (reply.state === 'running')
          return revision === this.revision && !options.signal?.aborted;
      } catch {
        // The provider exposes a combined result.
      }
      if (revision !== this.revision || options.signal?.aborted) return false;
      logger.warn('TunnelProbe', 'Network Extension HTTPS check failed', {
        stage: options.stage,
        attempt: i + 1,
        attempts: options.attempts,
        timeoutMs: timeout,
        durationMs: Date.now() - started,
      });
    }
    return false;
  }

  async counters() {
    const reply = await this.send('stats', this.strict);
    if (reply.state !== 'running') return null;
    return {
      uploadBytes: reply.uploadBytes ?? 0,
      downloadBytes: reply.downloadBytes ?? 0,
    };
  }
}

const bridge = loadBridge();
export const macVpn = bridge ? new MacVpnSession(bridge) : undefined;
