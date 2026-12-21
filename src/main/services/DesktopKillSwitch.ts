import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { domainToASCII } from 'node:url';
import type { AppSessionSnapshot } from '@/shared/ipc';
import { unbracketIpv6 } from '@/shared/networkAddresses';
import type { VlessConfig } from '@/shared/types';

const BOOT_ID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

type State = AppSessionSnapshot['killSwitch'];
type Command =
  | 'status'
  | 'lock'
  | 'allow'
  | 'attach'
  | 'split'
  | 'resolve'
  | 'unlock'
  | 'request-unlock';
export type RunGuard = (command: Command, ...args: string[]) => Promise<string>;

/** The helper never accepted a command, e.g. PolicyKit approval was declined. */
export class GuardNotStarted extends Error {}

export class DesktopKillSwitch {
  private state: State;
  private loaded = false;
  private queue = Promise.resolve();
  private revision = 0;
  private hasPermits = false;

  // Serialize the marker mutation and the corresponding native transaction.
  // Recovery inside a failed transaction must stay in the same queue item.
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const operation = this.queue.then(work);
    this.queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  constructor(
    private readonly marker: () => string,
    private readonly run: RunGuard,
    private readonly elevated: () => Promise<boolean>,
    private readonly platform: 'Windows' | 'Linux' | 'macOS',
    private readonly bootId?: () => string | undefined,
    private readonly acquire?: (signal?: AbortSignal) => Promise<void>,
  ) {}

  get status(): State {
    if (!this.loaded) {
      this.loaded = true;
      if (fs.existsSync(this.marker())) {
        this.state = 'recovery';
        const boot = this.bootId?.();
        if (boot && BOOT_ID.test(boot)) {
          try {
            const previous = fs.readFileSync(this.marker(), 'utf8');
            if (
              BOOT_ID.test(previous) &&
              previous.toLowerCase() !== boot.toLowerCase()
            ) {
              this.forget();
            } else if (previous === '1' && this.platform === 'Windows') {
              // An old marker cannot prove a reboot today. Keep recovery
              // until inspection or a *subsequent* confirmed restart.
              const marker = this.marker();
              const temp = marker + '.' + randomUUID();
              fs.writeFileSync(temp, boot, { flag: 'wx' });
              try {
                fs.renameSync(temp, marker);
              } finally {
                fs.rmSync(temp, { force: true });
              }
            }
          } catch {
            // Unreadable state still needs explicit recovery.
          }
        }
      }
    }
    return this.state;
  }

  // A marker records intent, never proof that protection is in force. It is
  // written before the first transaction, covering a crash during commit.
  recover(): Promise<void> {
    return this.enqueue(() => this.inspect());
  }

  private async inspect(): Promise<void> {
    const revision = this.revision;
    if (this.status !== 'recovery') return;
    const result = await this.run('status').catch(() => 'unknown');
    if (this.state !== 'recovery' || revision !== this.revision) return;
    if (result === 'active') {
      this.state = 'active';
      this.hasPermits = true;
    }
    if (result === 'off') this.forget();
  }

  invalidate(): void {
    this.revision++;
    if (this.status === 'active') this.state = 'recovery';
  }

  protected forget(): void {
    fs.rmSync(this.marker(), { force: true });
    this.hasPermits = false;
    this.state = undefined;
  }

  lock(signal?: AbortSignal): Promise<void> {
    return this.enqueue(() => this.applyBlock(signal));
  }

  // macOS parks the provider as part of stopping its core. Elsewhere restore
  // the base policy even if startup failed part-way through authorization.
  park(): Promise<void> {
    return this.enqueue(async () => {
      if (
        this.platform !== 'macOS' &&
        this.hasPermits &&
        this.status === 'active'
      ) {
        await this.applyBlock();
      }
    });
  }

  private async applyBlock(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const revision = this.revision;
    const first = !this.status;
    if (first) {
      fs.writeFileSync(this.marker(), this.bootId?.() ?? '1', { flag: 'wx' });
    }
    this.state = 'recovery';
    try {
      if (this.acquire) await this.acquire(signal);
      else await this.run('lock');
      if (revision !== this.revision) throw new Error('VPN session changed');
      this.hasPermits = false;
      this.state = 'active';
    } catch (error) {
      if (first && error instanceof GuardNotStarted) this.forget();
      else if (revision === this.revision && !signal?.aborted)
        await this.inspect();
      if (this.platform === 'macOS') {
        throw new Error(
          'Kill Switch: ' +
            (error instanceof Error
              ? error.message
              : 'macOS VPN authorization failed'),
          { cause: error },
        );
      }
      throw new Error(
        this.platform === 'Linux'
          ? 'Kill Switch: could not block traffic. Check nftables, iproute2, Python 3 and administrator permissions.'
          : 'Kill Switch: Windows failed to apply the network block. Connection cancelled.',
        { cause: error },
      );
    }
  }

  unlock(): Promise<void> {
    return this.enqueue(() => this.removeBlock());
  }

  private async removeBlock(): Promise<void> {
    if (!this.status) return;
    try {
      await this.run((await this.elevated()) ? 'unlock' : 'request-unlock');
      this.forget();
    } catch {
      this.state = 'recovery';
      throw new Error(
        `Kill Switch: could not remove the block. Retry as Administrator or restart ${this.platform}.`,
      );
    }
  }

  resolve(address: string, resolvers: readonly string[]): Promise<string> {
    return this.enqueue(() => this.resolveInsideBlock(address, resolvers));
  }

  private async resolveInsideBlock(
    address: string,
    resolvers: readonly string[],
  ): Promise<string> {
    const host = unbracketIpv6(address);
    if (this.status === 'active' && net.isIP(host)) return host;
    const domain = domainToASCII(host).replace(/\.$/, '');
    if (
      this.status !== 'active' ||
      !domain ||
      domain.length > 253 ||
      /[\s\\/?#@:%]/.test(host) ||
      !domain
        .split('.')
        .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    ) {
      throw new Error('Kill Switch: invalid VPN hostname or inactive policy.');
    }
    // Never open general DNS access for the system resolver. The
    // helper gets a temporary exception to the user's DNS IP over HTTPS.
    for (const raw of resolvers.slice(0, 2)) {
      const resolver = unbracketIpv6(raw);
      if (!net.isIP(resolver)) continue;
      const ip = await this.run('resolve', domain, resolver).catch(() => '');
      if (net.isIP(ip)) return ip;
    }
    throw new Error(
      'Kill Switch: VPN hostname lookup failed. Use a server IP or a DNS resolver supporting HTTPS.',
    );
  }

  authorize(
    step: 'allow' | 'attach',
    server: Pick<VlessConfig, 'address' | 'port'>,
    splitPid?: number,
  ): Promise<void> {
    const { address, port } = server;
    return this.enqueue(() => this.permit(step, address, port, splitPid));
  }

  private async permit(
    step: 'allow' | 'attach',
    address: string,
    port: number,
    splitPid?: number,
  ): Promise<void> {
    if (
      this.status !== 'active' ||
      !net.isIP(address) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535
    ) {
      throw new Error('Kill Switch: invalid VPN endpoint or inactive policy.');
    }
    try {
      this.hasPermits = true;
      await this.run(step, address, String(port));
      if (
        splitPid !== undefined &&
        step === 'attach' &&
        this.platform === 'Windows'
      ) {
        await this.run('split', String(splitPid));
      }
    } catch {
      this.state = 'recovery';
      await this.inspect();
      throw new Error(
        'Kill Switch: could not authorize the VPN endpoint or TUN adapter.',
      );
    }
  }
}
