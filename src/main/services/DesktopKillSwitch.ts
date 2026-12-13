import fs from 'node:fs';
import net from 'node:net';
import { domainToASCII } from 'node:url';
import type { AppSessionSnapshot } from '@/shared/ipc';
import { unbracketIpv6 } from '@/shared/networkAddresses';
import type { VlessConfig } from '@/shared/types';

type State = AppSessionSnapshot['killSwitch'];
type Command =
  | 'status'
  | 'lock'
  | 'allow'
  | 'attach'
  | 'resolve'
  | 'unlock'
  | 'request-unlock';
export type RunGuard = (command: Command, ...args: string[]) => Promise<string>;

/** The helper never accepted a command, e.g. PolicyKit approval was declined. */
export class GuardNotStarted extends Error {}

export class DesktopKillSwitch {
  private state: State;
  private loaded = false;
  constructor(
    private readonly marker: () => string,
    private readonly run: RunGuard,
    private readonly elevated: () => Promise<boolean>,
    private readonly platform: 'Windows' | 'Linux' | 'macOS',
    private readonly bootId?: () => string | undefined,
  ) {}

  get status(): State {
    if (!this.loaded) {
      this.loaded = true;
      if (fs.existsSync(this.marker())) {
        this.state = 'recovery';
        const boot = this.bootId?.();
        if (boot) {
          try {
            const previous = fs.readFileSync(this.marker(), 'utf8');
            if (/^[a-f0-9-]{36}$/i.test(previous) && previous !== boot) {
              this.forget();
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
  async recover(): Promise<void> {
    if (this.status !== 'recovery') return;
    const result = await this.run('status').catch(() => 'unknown');
    if (this.state !== 'recovery') return;
    if (result === 'active') this.state = 'active';
    if (result === 'off') this.forget();
  }

  invalidate(): void {
    if (this.status === 'active') this.state = 'recovery';
  }

  private forget(): void {
    fs.rmSync(this.marker(), { force: true });
    this.state = undefined;
  }

  async lock(): Promise<void> {
    const first = !this.status;
    if (first) {
      fs.writeFileSync(this.marker(), this.bootId?.() ?? '1', { flag: 'wx' });
    }
    this.state = 'recovery';
    try {
      await this.run('lock');
      this.state = 'active';
    } catch (error) {
      if (first && error instanceof GuardNotStarted) this.forget();
      else await this.recover();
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

  async unlock(): Promise<void> {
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

  async resolve(
    address: string,
    resolvers: readonly string[],
  ): Promise<string> {
    const host = unbracketIpv6(address);
    if (this.status === 'active' && net.isIP(host)) return host;
    const domain = domainToASCII(host);
    if (
      this.status !== 'active' ||
      !domain ||
      domain.length > 253 ||
      !/^[a-z0-9.-]+$/i.test(domain)
    ) {
      throw new Error('Kill Switch: invalid VPN hostname or inactive policy.');
    }
    // Never open general DNS access for the system resolver. The
    // helper gets a temporary exception to the user's DNS IP over HTTPS.
    for (const resolver of resolvers.slice(0, 2)) {
      if (!net.isIP(resolver)) continue;
      const ip = await this.run('resolve', domain, resolver).catch(() => '');
      if (net.isIP(ip)) return ip;
    }
    throw new Error(
      'Kill Switch: VPN hostname lookup failed. Use a server IP or a DNS resolver supporting HTTPS.',
    );
  }

  async authorize(
    step: 'allow' | 'attach',
    server: Pick<VlessConfig, 'address' | 'port'>,
  ): Promise<void> {
    const { address, port } = server;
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
      await this.run(step, address, String(port));
    } catch {
      this.state = 'recovery';
      await this.recover();
      throw new Error(
        'Kill Switch: could not authorize the VPN endpoint or TUN adapter.',
      );
    }
  }
}
