import { createRequire } from 'node:module';
import path from 'node:path';
import { app } from 'electron';
import { getBinResourcesPath } from '@/main/utils/runtimePaths';
import type { XrayConfig } from '@/shared/xray-types';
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
    outbounds: source.outbounds.map((o) =>
      strict && o.tag === 'direct'
        ? { tag: 'direct', protocol: 'blackhole', settings: {} }
        : o,
    ),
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
  ) {
    const task = this.queue.then(async () => {
      const result = await this.request({ op, strict, ...args });
      if (result.state !== 'off' && result.strict !== strict)
        throw new Error('VPN policy mismatch');
      return result;
    });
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
      const revision = this.revision;
      void this.check()
        .then((ok) => {
          if (revision !== this.revision || ok) return;
          this.unwatch();
          this.endpoint = '';
          this.guard.invalidate();
          this.onLoss?.();
        })
        .finally(() => {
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

  private async ensure(strict: boolean) {
    this.unwatch();
    this.endpoint = '';
    const reply = await this.send('ensure', strict, { mtu: this.mtu() });
    if (reply.state !== 'parked')
      throw new Error('macOS failed to retain the VPN routes');
    this.strict = strict;
    this.running = false;
    this.watch();
  }

  private async release(strict: boolean) {
    this.unwatch();
    const result = await this.send('release', strict);
    if (result.state !== 'off') throw new Error('macOS did not stop the VPN');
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

  async start(source: XrayConfig, strict: boolean) {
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
      if (!strict) await this.ensure(false);
      const reply = await this.send('replace', strict, {
        config,
        endpoint: this.endpoint,
      });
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
      this.guard.invalidate();
      this.onLoss?.();
      throw error;
    }
  }

  async stop() {
    if (this.strict) await this.park();
    else await this.release(false);
  }

  async check(): Promise<boolean> {
    const revision = this.revision;
    try {
      const reply = await this.send('status', this.strict);
      if (revision !== this.revision) return false;
      if (reply.state === 'off') {
        this.running = false;
        return false;
      }
      return reply.state === (this.running ? 'running' : 'parked');
    } catch {
      return false;
    }
  }

  async probe(options: CoreTrafficProbeOptions) {
    const revision = this.revision;
    for (
      let i = 0;
      i < options.attempts && !options.signal?.aborted && this.running;
      i++
    ) {
      if (i && options.gapMs)
        await new Promise((resolve) => setTimeout(resolve, options.gapMs));
      if (revision !== this.revision || options.signal?.aborted) return false;
      try {
        const reply = await this.send('probe', this.strict, {
          timeout: Math.min(15000, options.timeoutMs),
        });
        if (reply.state === 'running')
          return revision === this.revision && !options.signal?.aborted;
      } catch {
        /* Retry only through the provider. */
      }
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
