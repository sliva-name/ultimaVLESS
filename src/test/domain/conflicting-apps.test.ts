import { describe, expect, it, vi } from 'vitest';
import {
  ConflictingAppsService,
  isTunnelAdapter,
  matchConflictingApps,
  parseTasklistCsv,
  type RunningProcess,
} from '@/main/services/ConflictingAppsService';
import { CONFLICTING_APPS } from '@/main/services/conflictingApps/catalog';
import {
  findForeignTunnels,
  parseNetshRoutes,
  type ForeignTunnel,
} from '@/main/services/conflictingApps/foreignTunnels';
import type { CommandOutput } from '@/main/services/platform/commandRunner';
import { parseRoutePrint } from '@/main/services/tunRoute/windowsNativeRouting';

function tasklist(processes: RunningProcess[]): string {
  return processes
    .map(({ image, pid }) => `"${image}","${pid}","Console","1","12${pid} K"`)
    .join('\r\n');
}

// Our own TUN (18, alias ultima0) is up next to Wi-Fi; Cloudflare WARP holds
// 0.0.0.0/0, a WireGuard-style tunnel holds both halves, a Hyper-V switch
// has a default route of its own and Tailscale is up without an exit node.
const ROUTE_PRINT = `
===========================================================================
Interface List
 18...........................Wintun Tunnel
 10...98 fe 3e 3d f8 b0 ......Intel(R) Wi-Fi 6E AX210 160MHz
 30...........................Cloudflare WARP Interface Tunnel
 41...........................Wintun Userspace Tunnel
 52...........................Tailscale Tunnel
 45...00 15 5d 08 e6 0d ......Hyper-V Virtual Ethernet Adapter
  1...........................Software Loopback Interface 1
===========================================================================
`;

const NETSH_ROUTES = `
Publish  Type      Met  Prefix                    Idx  Gateway/Interface Name
-------  --------  ---  ------------------------  ---  ------------------------
No       Manual    0    0.0.0.0/0                  10  192.168.0.1
No       Manual    0    0.0.0.0/0                  18  ultima0
No       Manual    0    0.0.0.0/0                  30  CloudflareWARP
No       Manual    0    0.0.0.0/1                  41  wg0
No       Manual    0    128.0.0.0/1                41  wg0
No       Manual    256  0.0.0.0/0                  45  172.20.0.1
No       System    256  100.64.0.0/10              52  Tailscale
No       System    256  127.0.0.0/8                 1  Loopback Pseudo-Interface 1
No       System    256  192.168.0.0/24             10  Wi-Fi
`;

const WARP_TUNNEL: ForeignTunnel = {
  interfaceIndex: 30,
  name: 'CloudflareWARP',
  description: 'Cloudflare WARP Interface Tunnel',
};

function createService(options: {
  processes: () => RunningProcess[];
  ownPids?: number[];
  onTaskkill?: (args: string[]) => void;
  routePrint?: string;
  netshRoutes?: string;
}) {
  const calls: string[][] = [];
  const stdoutOf = (command: string): string => {
    if (command === 'tasklist') return tasklist(options.processes());
    if (command === 'route') return options.routePrint ?? '';
    if (command === 'netsh') return options.netshRoutes ?? '';
    return '';
  };
  const run = vi.fn(
    async (command: string, args: string[]): Promise<CommandOutput> => {
      calls.push([command, ...args]);
      if (command === 'taskkill') options.onTaskkill?.(args);
      return { code: 0, stdout: stdoutOf(command), stderr: '' };
    },
  );
  const service = new ConflictingAppsService({
    platform: 'win32',
    run,
    ownProcessIds: () => options.ownPids ?? [],
    selfPid: 1000,
    sleep: async () => undefined,
  });
  return { service, calls, run };
}

describe('tasklist parsing', () => {
  it('reads image and PID from the CSV, ignoring localized columns', () => {
    expect(
      parseTasklistCsv(
        [
          '"System Idle Process","0","Services","0","8 K"',
          '"v2rayN.exe","4242","Console","1","120 340 K"',
          '"Mullvad VPN.exe","77","Console","1","1 K"',
          '"odd""name.exe","88","Console","1","1 K"',
          'ИНФОРМАЦИЯ: задачи, отвечающие заданным критериям, отсутствуют.',
        ].join('\r\n'),
      ),
    ).toEqual([
      { image: 'v2rayN.exe', pid: 4242 },
      { image: 'Mullvad VPN.exe', pid: 77 },
      { image: 'odd"name.exe', pid: 88 },
    ]);
  });
});

describe('conflicting app matching', () => {
  it('groups processes per product and separates services', () => {
    const apps = matchConflictingApps(
      [
        { image: 'NordVPN.exe', pid: 10 },
        { image: 'nordvpn-service.exe', pid: 11 },
        { image: 'wireguard.exe', pid: 12 },
        { image: 'winws.exe', pid: 13 },
        { image: 'explorer.exe', pid: 14 },
      ],
      CONFLICTING_APPS,
      new Set(),
    );

    // Catalog order, not process order. Without a tunnel on the default
    // route a VPN client is listed but idle (#112); a DPI tool works as
    // soon as it runs.
    expect(apps).toEqual([
      {
        id: 'wireguard',
        name: 'WireGuard',
        category: 'vpn',
        processes: [],
        services: [{ pid: 12, image: 'wireguard.exe' }],
        tunnels: [],
        active: false,
      },
      {
        id: 'nordvpn',
        name: 'NordVPN',
        category: 'vpn',
        processes: [{ pid: 10, image: 'NordVPN.exe' }],
        services: [{ pid: 11, image: 'nordvpn-service.exe' }],
        tunnels: [],
        active: false,
      },
      {
        id: 'zapret',
        name: 'zapret (winws)',
        category: 'dpi',
        processes: [{ pid: 13, image: 'winws.exe' }],
        services: [],
        tunnels: [],
        active: true,
      },
    ]);
  });

  it('marks a VPN active by its tunnel and names an unknown tunnel by its adapter', () => {
    const apps = matchConflictingApps(
      [{ image: 'warp-svc.exe', pid: 40 }],
      CONFLICTING_APPS,
      new Set(),
      [
        WARP_TUNNEL,
        {
          interfaceIndex: 41,
          name: 'wg0',
          description: 'Wintun Userspace Tunnel',
        },
      ],
    );

    expect(apps).toEqual([
      {
        id: 'warp',
        name: 'Cloudflare WARP',
        category: 'vpn',
        processes: [],
        services: [{ pid: 40, image: 'warp-svc.exe' }],
        tunnels: [
          {
            name: 'CloudflareWARP',
            description: 'Cloudflare WARP Interface Tunnel',
          },
        ],
        active: true,
      },
      {
        id: 'tunnel:wg0',
        name: 'wg0',
        category: 'vpn',
        processes: [],
        services: [],
        tunnels: [{ name: 'wg0', description: 'Wintun Userspace Tunnel' }],
        active: true,
      },
    ]);
  });

  it('keeps proxy clients and cores active whenever they run', () => {
    const apps = matchConflictingApps(
      [
        { image: 'v2rayN.exe', pid: 300 },
        { image: 'psiphon3.exe', pid: 301 },
        { image: 'xray.exe', pid: 302 },
      ],
      CONFLICTING_APPS,
      new Set(),
    );

    expect(apps.map((app) => [app.id, app.active])).toEqual([
      ['psiphon', true],
      ['v2rayn', true],
      ['core-xray', true],
    ]);
  });

  it('recognizes v2RayTun by its GUI and by the cores it ships', () => {
    const apps = matchConflictingApps(
      [
        { image: 'v2RayTun.exe', pid: 22504 },
        { image: 'xraycore.exe', pid: 22510 },
        { image: 'libhost.exe', pid: 22511 },
      ],
      CONFLICTING_APPS,
      new Set(),
    );

    expect(apps).toEqual([
      expect.objectContaining({
        id: 'v2raytun',
        processes: [
          { pid: 22504, image: 'v2RayTun.exe' },
          { pid: 22510, image: 'xraycore.exe' },
          { pid: 22511, image: 'libhost.exe' },
        ],
      }),
    ]);
  });

  it('keeps catalog ids unique and image names lower-case', () => {
    const ids = CONFLICTING_APPS.map((app) => app.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const app of CONFLICTING_APPS) {
      for (const image of [...app.images, ...(app.services ?? [])]) {
        expect(image).toBe(image.toLowerCase());
        expect(image.endsWith('.exe')).toBe(true);
      }
    }
  });
});

describe('foreign tunnels', () => {
  it('reads capture routes and adapter aliases from netsh', () => {
    const table = parseNetshRoutes(NETSH_ROUTES);

    expect(table.captureRoutes).toEqual([
      { prefix: '0.0.0.0/0', interfaceIndex: 10 },
      { prefix: '0.0.0.0/0', interfaceIndex: 18 },
      { prefix: '0.0.0.0/0', interfaceIndex: 30 },
      { prefix: '0.0.0.0/1', interfaceIndex: 41 },
      { prefix: '128.0.0.0/1', interfaceIndex: 41 },
      { prefix: '0.0.0.0/0', interfaceIndex: 45 },
    ]);
    expect(Object.fromEntries(table.aliases)).toEqual({
      1: 'Loopback Pseudo-Interface 1',
      10: 'Wi-Fi',
      18: 'ultima0',
      30: 'CloudflareWARP',
      41: 'wg0',
      52: 'Tailscale',
    });
  });

  it('finds other VPNs on the default route, not our TUN or the uplinks', () => {
    expect(
      findForeignTunnels({
        interfaces: parseRoutePrint(ROUTE_PRINT).interfaces,
        routes: parseNetshRoutes(NETSH_ROUTES),
        isTunnelAdapter,
      }),
    ).toEqual([
      WARP_TUNNEL,
      {
        interfaceIndex: 41,
        name: 'wg0',
        description: 'Wintun Userspace Tunnel',
      },
    ]);
  });

  it('catches both halves on any adapter and hides unreadable names', () => {
    const routes = parseNetshRoutes(
      [
        'No  Manual  0  0.0.0.0/1    7  ��� ���',
        'No  Manual  0  128.0.0.0/1  7  ��� ���',
      ].join('\r\n'),
    );

    expect(
      findForeignTunnels({
        interfaces: [
          { index: 7, mac: null, description: 'Some Tunnel Driver' },
        ],
        routes,
        isTunnelAdapter: () => false,
      }),
    ).toEqual([
      { interfaceIndex: 7, name: null, description: 'Some Tunnel Driver' },
    ]);
  });

  it('tells VPN adapters from the adapters a default route normally sits on', () => {
    const uplinks: Array<[string, string]> = [
      ['Wi-Fi', 'Intel(R) Wi-Fi 6E AX210 160MHz'],
      ['Ethernet', 'Realtek PCIe GbE Family Controller'],
      ['Беспроводная сеть', 'MediaTek Wi-Fi 6 MT7921 Wireless LAN Card'],
      ['vEthernet (Default Switch)', 'Hyper-V Virtual Ethernet Adapter'],
      ['Ethernet 2', 'Remote NDIS based Internet Sharing Device'],
      ['Ростелеком', 'WAN Miniport (PPPOE)'],
    ];
    for (const [name, description] of uplinks) {
      expect(isTunnelAdapter(name, description), name).toBe(false);
    }
    expect(isTunnelAdapter('NordLynx', 'NordLynx Tunnel')).toBe(true);
    expect(isTunnelAdapter('tun0', 'Wintun Userspace Tunnel')).toBe(true);
    expect(
      isTunnelAdapter('Ethernet 3', 'Kaspersky Security Data Escort Adapter'),
    ).toBe(true);
  });
});

describe('ConflictingAppsService', () => {
  it('is Windows-only', async () => {
    const service = new ConflictingAppsService({ platform: 'linux' });
    await expect(service.scan()).resolves.toEqual({
      supported: false,
      apps: [],
    });
  });

  it('tells our own Xray processes from another client’s by PID', async () => {
    const { service, calls } = createService({
      processes: () => [
        { image: 'xray.exe', pid: 200 },
        { image: 'xray.exe', pid: 201 },
        { image: 'xray.exe', pid: 202 },
        { image: 'v2rayN.exe', pid: 300 },
      ],
      // The connection core and a real-delay probe.
      ownPids: [200, 202],
    });

    const scan = await service.scan();

    expect(scan.supported).toBe(true);
    expect(scan.apps.map((app) => app.id)).toEqual(['v2rayn', 'core-xray']);
    expect(scan.apps[1].processes).toEqual([{ pid: 201, image: 'xray.exe' }]);
    // Plain console tools — no PowerShell round trip that could time out.
    expect(calls).toEqual([
      ['tasklist', '/FO', 'CSV', '/NH'],
      ['route', 'print', '-4'],
      ['netsh', 'interface', 'ipv4', 'show', 'route'],
    ]);
  });

  it('flags a VPN only while its tunnel holds the default route (#112)', async () => {
    const processes = () => [
      { image: 'Cloudflare WARP.exe', pid: 40 },
      { image: 'warp-svc.exe', pid: 41 },
      { image: 'AmneziaVPN.exe', pid: 50 },
      { image: 'AmneziaVPN-service.exe', pid: 51 },
    ];
    const connected = createService({
      processes,
      routePrint: ROUTE_PRINT,
      netshRoutes: NETSH_ROUTES,
    });
    const idle = createService({ processes });

    const busy = await connected.service.scan();
    const quiet = await idle.service.scan();

    expect(busy.apps.map((app) => [app.id, app.active])).toEqual([
      ['amneziavpn', false],
      ['warp', true],
      ['tunnel:wg0', true],
    ]);
    expect(quiet.apps.map((app) => [app.id, app.active])).toEqual([
      ['amneziavpn', false],
      ['warp', false],
    ]);
  });

  it('still lists running apps when the routing table cannot be read', async () => {
    const service = new ConflictingAppsService({
      platform: 'win32',
      ownProcessIds: () => [],
      selfPid: 1000,
      run: async (command) => {
        if (command !== 'tasklist') throw new Error('route.exe is missing');
        return {
          code: 0,
          stdout: tasklist([{ image: 'v2rayN.exe', pid: 300 }]),
          stderr: '',
        };
      },
    });

    const scan = await service.scan();

    expect(scan.apps).toEqual([
      expect.objectContaining({ id: 'v2rayn', active: true, tunnels: [] }),
    ]);
  });

  it('cannot close a tunnel it found on its own', async () => {
    const { service } = createService({
      processes: () => [],
      routePrint: ROUTE_PRINT,
      netshRoutes: NETSH_ROUTES,
    });

    await expect(service.close('tunnel:wg0')).rejects.toThrow(
      'Unknown application',
    );
  });

  it('gives the same answer on every scan', async () => {
    const { service } = createService({
      processes: () => [
        { image: 'xray.exe', pid: 201 },
        { image: 'Windscribe.exe', pid: 50 },
      ],
    });

    const scans = await Promise.all([
      service.scan(),
      service.scan(),
      service.scan(),
    ]);

    for (const scan of scans) {
      expect(scan.apps.map((app) => app.id)).toEqual([
        'windscribe',
        'core-xray',
      ]);
    }
  });

  it('closes politely first and stops there when that works', async () => {
    let running: RunningProcess[] = [
      { image: 'v2rayN.exe', pid: 300 },
      { image: 'explorer.exe', pid: 1 },
    ];
    const { service, calls } = createService({
      processes: () => running,
      onTaskkill: () => {
        running = running.filter((proc) => proc.pid !== 300);
      },
    });

    const result = await service.close('v2rayn');

    expect(result.closed).toBe(true);
    expect(result.remaining).toEqual([]);
    expect(result.scan.apps).toEqual([]);
    expect(calls.filter(([command]) => command === 'taskkill')).toEqual([
      ['taskkill', '/T', '/PID', '300'],
    ]);
  });

  it('forces survivors and leaves services alone', async () => {
    let running: RunningProcess[] = [
      { image: 'NordVPN.exe', pid: 10 },
      { image: 'nordvpn-service.exe', pid: 11 },
    ];
    const { service, calls } = createService({
      processes: () => running,
      onTaskkill: (args) => {
        if (args.includes('/F')) {
          running = running.filter((proc) => proc.pid !== 10);
        }
      },
    });

    const result = await service.close('nordvpn');

    expect(calls.filter(([command]) => command === 'taskkill')).toEqual([
      ['taskkill', '/T', '/PID', '10'],
      ['taskkill', '/F', '/T', '/PID', '10'],
    ]);
    expect(result.closed).toBe(true);
    expect(result.scan.apps).toEqual([
      expect.objectContaining({
        id: 'nordvpn',
        processes: [],
        services: [{ pid: 11, image: 'nordvpn-service.exe' }],
      }),
    ]);
  });

  it('reports processes that survive even a forced kill', async () => {
    const { service } = createService({
      processes: () => [{ image: 'winws.exe', pid: 13 }],
    });

    const result = await service.close('zapret');

    expect(result.closed).toBe(false);
    expect(result.remaining).toEqual([{ pid: 13, image: 'winws.exe' }]);
  });

  it('starts a fresh TUN check per attempt and fills it in the background', async () => {
    let running: RunningProcess[] = [{ image: 'v2rayN.exe', pid: 300 }];
    const { service } = createService({ processes: () => running });
    const changes: Array<ReturnType<typeof service.getTunCheck>> = [];
    service.on('tun-check-changed', () => changes.push(service.getTunCheck()));

    expect(service.getTunCheck()).toBeNull();
    service.startTunCheck();
    expect(service.getTunCheck()).toEqual({
      id: 1,
      scan: null,
      resolved: false,
    });
    await vi.waitFor(() =>
      expect(service.getTunCheck()?.scan?.apps.map((app) => app.id)).toEqual([
        'v2rayn',
      ]),
    );

    running = [];
    service.startTunCheck();
    expect(service.getTunCheck()).toMatchObject({ id: 2, scan: null });
    await vi.waitFor(() =>
      expect(service.getTunCheck()?.scan).toEqual({
        supported: true,
        apps: [],
      }),
    );
    expect(changes.map((check) => check?.id)).toEqual([1, 1, 2, 2]);
  });

  it('marks the TUN check resolved once the user closes an app', async () => {
    let running: RunningProcess[] = [{ image: 'v2rayN.exe', pid: 300 }];
    const { service } = createService({
      processes: () => running,
      onTaskkill: () => {
        running = [];
      },
    });
    service.startTunCheck();
    await vi.waitFor(() => expect(service.getTunCheck()?.scan).not.toBeNull());

    await service.close('v2rayn');

    expect(service.getTunCheck()).toEqual({
      id: 1,
      scan: { supported: true, apps: [] },
      resolved: true,
    });
  });

  it('does not let an older scan overwrite a newer TUN check result', async () => {
    let release: (() => void) | null = null;
    let calls = 0;
    const service = new ConflictingAppsService({
      platform: 'win32',
      ownProcessIds: () => [],
      selfPid: 1000,
      run: async (command) => {
        if (command !== 'tasklist') return { code: 0, stdout: '', stderr: '' };
        calls += 1;
        if (calls === 1) {
          // The first scan sees v2rayN but answers last.
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return {
            code: 0,
            stdout: tasklist([{ image: 'v2rayN.exe', pid: 300 }]),
            stderr: '',
          };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });

    service.startTunCheck();
    await service.scan();
    expect(service.getTunCheck()?.scan?.apps).toEqual([]);
    release!();
    await vi.waitFor(() => expect(calls).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(service.getTunCheck()?.scan?.apps).toEqual([]);
  });

  it('never starts a TUN check outside Windows', () => {
    const service = new ConflictingAppsService({ platform: 'linux' });
    service.startTunCheck();
    expect(service.getTunCheck()).toBeNull();
  });

  it('refuses ids outside the catalog and never kills itself', async () => {
    const { service, calls } = createService({
      processes: () => [{ image: 'v2rayN.exe', pid: 1000 }],
    });

    await expect(service.close('explorer')).rejects.toThrow(
      'Unknown application',
    );
    const result = await service.close('v2rayn');
    expect(result.closed).toBe(true);
    expect(calls.some(([command]) => command === 'taskkill')).toBe(false);
  });
});
