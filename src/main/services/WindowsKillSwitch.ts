import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { domainToASCII } from 'node:url';
import { promisify } from 'node:util';
import { app } from 'electron';
import { getBinResourcesPath } from '@/main/utils/runtimePaths';
import type { AppSessionSnapshot } from '@/shared/ipc';
import { unbracketIpv6 } from '@/shared/networkAddresses';
import type { VlessConfig } from '@/shared/types';
import { isElevatedOnWindows } from './PrivilegeService';

type State = AppSessionSnapshot['killSwitch'];
type Command =
  | 'status'
  | 'lock'
  | 'allow'
  | 'attach'
  | 'resolve'
  | 'unlock'
  | 'request-unlock';
type Run = (command: Command, ...args: string[]) => Promise<string>;

const invoke = promisify(execFile);
const runNative: Run = async (command, ...args) => {
  // Wait for process exit even on timeout. A late unlock must never race a
  // new connection. UAC stays serialized on the session queue until answered.
  const exe = path.join(getBinResourcesPath(), 'ultima-wfp.exe');
  const { stdout } = await invoke(exe, [command, ...args], {
    windowsHide: true,
    timeout: command === 'request-unlock' ? 0 : 15000,
    maxBuffer: 4096,
  });
  return stdout.trim();
};

export class WindowsKillSwitch {
  private state: State;
  private loaded = false;
  constructor(
    private readonly marker = () =>
      path.join(app.getPath('userData'), 'wfp-session'),
    private readonly run: Run = runNative,
    private readonly elevated = () => isElevatedOnWindows(),
  ) {}

  get status(): State {
    if (!this.loaded) {
      this.loaded = true;
      if (fs.existsSync(this.marker())) this.state = 'recovery';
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

  private forget(): void {
    fs.rmSync(this.marker(), { force: true });
    this.state = undefined;
  }

  async lock(): Promise<void> {
    if (!this.status) {
      fs.writeFileSync(this.marker(), '1', { flag: 'wx' });
    }
    this.state = 'recovery';
    try {
      await this.run('lock');
      this.state = 'active';
    } catch {
      await this.recover();
      throw new Error(
        'Kill Switch: Windows failed to apply the network block. Connection cancelled.',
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
        'Kill Switch: could not remove the block. Retry as Administrator or restart Windows.',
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
    // Never open general DNS access for the Windows resolver. Only the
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

export const windowsKillSwitch =
  process.platform === 'win32' ? new WindowsKillSwitch() : undefined;
