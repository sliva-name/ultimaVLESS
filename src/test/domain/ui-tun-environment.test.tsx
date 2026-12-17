/* @vitest-environment jsdom */
import React from 'react';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import i18n from '@/renderer/i18n';
import { NetworkPage } from '@/renderer/pages/settings/NetworkPage';
import { DnsPage } from '@/renderer/pages/settings/DnsPage';
import { CorePage } from '@/renderer/pages/settings/CorePage';
import { ConflictingAppsPanel } from '@/renderer/components/ConflictingAppsPanel';
import { TunConflictNotice } from '@/renderer/components/TunConflictNotice';
import { KillSwitchNotice } from '@/renderer/components/KillSwitchNotice';
import { useModeChange } from '@/renderer/hooks/useModeChange';
import type { NetworkSettings } from '@/renderer/hooks/useNetworkSettings';
import type {
  ConflictingAppView,
  NetworkAdapterView,
  TunConflictCheck,
} from '@/shared/ipc';
import {
  DEFAULT_PERFORMANCE_SETTINGS,
  type PerformanceSettings,
} from '@/shared/types';
import {
  createElectronApiMock,
  installElectronApiMock,
} from '@/test/electronApiMock';
import { makeAppSnapshot } from '@/test/factories';
import { renderWithNetwork } from '@/test/renderPage';

const ADAPTERS: NetworkAdapterView[] = [
  {
    name: 'Беспроводная сеть',
    description: 'Intel(R) Wi-Fi 6E AX210 160MHz',
    ipv4: ['192.168.0.124'],
    gateway: '192.168.0.1',
    kind: 'physical',
    isAutomaticChoice: true,
  },
  {
    name: 'Ethernet 2',
    description: 'Realtek USB GbE Family Controller',
    ipv4: ['10.20.0.15'],
    gateway: '10.20.0.1',
    kind: 'physical',
    isAutomaticChoice: false,
  },
  {
    name: 'VirtualBox Host-Only Network',
    description: 'VirtualBox Host-Only Ethernet Adapter',
    ipv4: ['192.168.56.1'],
    gateway: null,
    kind: 'virtual',
    isAutomaticChoice: false,
  },
];

/** The network page wired to the title-bar mode switch, as in the shell. */
const NetworkPageWithModes: React.FC<{ net: NetworkSettings }> = ({ net }) => {
  const changeMode = useModeChange(net, false);
  return (
    <NetworkPage net={net} onModeChange={(mode) => void changeMode(mode)} />
  );
};

function renderNetworkPage(
  tunOutboundInterface = '',
  overrides: Partial<PerformanceSettings> = {},
  isConnected = false,
  page: 'network' | 'dns' | 'core' = 'network',
  platform: 'win32' | 'linux' | 'darwin' = 'win32',
  signedMac = false,
) {
  const electronApi = createElectronApiMock();
  if (platform !== 'win32') {
    electronApi.getTunCapabilityStatus.mockResolvedValue({
      platform,
      supported: platform === 'linux' || (platform === 'darwin' && signedMac),
      hasPrivileges: true,
      privilegeHint: null,
      unsupportedReason: null,
      routeMode: null,
      degradedReason: null,
    });
  }
  electronApi.getPerformanceSettings.mockResolvedValue({
    ...DEFAULT_PERFORMANCE_SETTINGS,
    tunOutboundInterface,
    ...overrides,
  });
  electronApi.listNetworkAdapters.mockResolvedValue({
    supported: true,
    adapters: ADAPTERS,
  });
  if (isConnected) {
    electronApi.getAppSnapshot.mockResolvedValue(
      makeAppSnapshot({
        session: {
          phase: 'connected',
          activeServerId: 'server-1',
          lastError: null,
          blockedServerIds: [],
        },
      }),
    );
  }
  installElectronApiMock(electronApi);
  renderWithNetwork((net) =>
    page === 'dns' ? (
      <DnsPage net={net} />
    ) : page === 'core' ? (
      <CorePage net={net} />
    ) : (
      <NetworkPageWithModes net={net} />
    ),
  );
  return electronApi;
}

beforeAll(async () => {
  await i18n.changeLanguage('ru');
});

describe('TUN adapter picker', () => {
  it('shows what automatic picks and saves a manual choice', async () => {
    const electronApi = renderNetworkPage();

    const trigger = await screen.findByRole('button', {
      name: 'Сетевой адаптер для TUN',
    });
    await waitFor(() =>
      expect(trigger).toHaveTextContent('Сейчас: Беспроводная сеть'),
    );
    expect(trigger).toHaveTextContent('Автоматически');

    fireEvent.click(trigger);
    const listbox = await screen.findByRole('listbox', {
      name: 'Сетевой адаптер для TUN',
    });
    const options = within(listbox).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      'АвтоматическиСейчас: Беспроводная сеть',
      'Беспроводная сетьIntel(R) Wi-Fi 6E AX210 160MHz · 192.168.0.124 · шлюз 192.168.0.1',
      'Ethernet 2Realtek USB GbE Family Controller · 10.20.0.15 · шлюз 10.20.0.1',
      'VirtualBox Host-Only NetworkVirtualBox Host-Only Ethernet Adapter · 192.168.56.1 · нет шлюза · виртуальный',
    ]);

    fireEvent.click(options[2]);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() =>
      expect(electronApi.setPerformanceSettings).toHaveBeenCalledWith(
        expect.objectContaining({ tunOutboundInterface: 'Ethernet 2' }),
      ),
    );
  });

  it('keeps a saved adapter that is gone and warns about it', async () => {
    renderNetworkPage('Ethernet 5');

    expect(
      await screen.findByText(
        'Адаптер «Ethernet 5» сейчас не подключён. TUN не подключится, пока он не появится, — или выберите «Автоматически».',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Сетевой адаптер для TUN' }),
    ).toHaveTextContent('Не найден — отключён?');
  });

  it('warns when the chosen adapter has no gateway', async () => {
    renderNetworkPage('VirtualBox Host-Only Network');

    expect(
      await screen.findByText(
        'У адаптера «VirtualBox Host-Only Network» нет шлюза по умолчанию — TUN не сможет достучаться через него до сервера.',
      ),
    ).toBeInTheDocument();
  });
});

describe('Desktop Kill Switch', () => {
  it('opts into Windows exclusions separately and saves the setting', async () => {
    const api = renderNetworkPage();
    const name = 'Разрешить исключения при Kill Switch';
    const guard = await screen.findByRole('switch', { name: 'Kill Switch' });
    expect(screen.queryByRole('switch', { name })).toBeNull();
    fireEvent.click(guard);
    const split = screen.getByRole('switch', { name });
    expect(split).not.toBeChecked();
    fireEvent.click(split);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(api.setPerformanceSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          tunKillSwitch: true,
          windowsKillSwitchExceptions: true,
        }),
      ),
    );
  });
  it('offers opt-in protection without Windows adapter settings on Linux', async () => {
    const api = renderNetworkPage('', {}, false, 'network', 'linux');
    expect(await screen.findByText(/nftables/)).toBeInTheDocument();
    expect(
      screen.queryByRole('switch', { name: 'Блокировать утечки DNS' }),
    ).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'Kill Switch' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(api.setPerformanceSettings).toHaveBeenCalledWith(
        expect.objectContaining({ tunKillSwitch: true }),
      ),
    );
  });
  it('offers opt-in protection in the macOS Network Extension build', async () => {
    const api = renderNetworkPage('', {}, false, 'network', 'darwin', true);
    expect(
      await screen.findByText(/Разрешите системное расширение/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Kill Switch' }));
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(api.setPerformanceSettings).toHaveBeenCalledWith(
        expect.objectContaining({ tunKillSwitch: true }),
      ),
    );
  });
  it('explains why a proxy-only macOS build has no toggle', async () => {
    renderNetworkPage('', {}, false, 'network', 'darwin');
    expect(await screen.findByText(/macOS.*Kill Switch/)).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Kill Switch' })).toBeNull();
  });
  it('opts in explicitly and covers DNS without changing the saved DNS preference', async () => {
    const api = renderNetworkPage();
    const toggle = await screen.findByRole('switch', { name: 'Kill Switch' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);
    expect(
      screen.getByRole('switch', { name: 'Блокировать утечки DNS' }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(api.setPerformanceSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          tunKillSwitch: true,
          tunBlockDnsLeaks: false,
        }),
      ),
    );
  });
  it('offers recovery without a selected server and reports unlock errors', async () => {
    const api = createElectronApiMock();
    installElectronApiMock(api);
    api.disconnect.mockResolvedValue({ ok: false });
    const session = {
      ...makeAppSnapshot().session,
      killSwitch: 'active' as const,
    };
    const { rerender } = render(
      <KillSwitchNotice session={{ ...session, phase: 'switching' }} />,
    );
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<KillSwitchNotice session={{ ...session, phase: 'failed' }} />);
    fireEvent.click(
      screen.getByRole('button', { name: 'Разрешить прямой доступ' }),
    );
    expect(
      await screen.findByText(/Не удалось снять блокировку/),
    ).toBeInTheDocument();
    expect(api.disconnect).toHaveBeenCalledOnce();
  });
});

describe('TUN DNS leak block', () => {
  it('is off by default and saves when switched on', async () => {
    const electronApi = renderNetworkPage();

    const toggle = await screen.findByRole('switch', {
      name: 'Блокировать утечки DNS',
    });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(
      screen.getByText(
        /локальный DNS-резолвер других программ \(127\.0\.0\.1:53\)/,
      ),
    ).toBeInTheDocument();

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));

    await waitFor(() =>
      expect(electronApi.setPerformanceSettings).toHaveBeenCalledWith(
        expect.objectContaining({ tunBlockDnsLeaks: true }),
      ),
    );
  });
});

describe('settings pages', () => {
  it('splits mode, DNS and the Xray internals into their own pages', async () => {
    renderNetworkPage();

    expect(await screen.findByText('Способ пинга')).toBeInTheDocument();
    expect(screen.queryByText('Удалённый DNS')).toBeNull();
    expect(screen.queryByText('MTU туннеля')).toBeNull();
    cleanup();

    renderNetworkPage('', {}, false, 'dns');
    expect(
      await screen.findByRole('radiogroup', { name: 'Удалённый DNS' }),
    ).toBeInTheDocument();
    // Explanations come verbatim from the translations.
    expect(
      screen.getByText(
        'Резолверы Xray (без localhost). В режиме TUN системный DNS на порту 53 перехватывается и идёт через прокси. Полная защита от утечек — только в TUN.',
      ),
    ).toBeInTheDocument();
    cleanup();

    renderNetworkPage('', {}, false, 'core');
    expect(await screen.findByText('MTU туннеля')).toBeInTheDocument();
    expect(screen.getByText('TCP Mux')).toBeInTheDocument();
  });

  it('resets only the core page and leaves it for the save bar', async () => {
    const electronApi = renderNetworkPage(
      '',
      { tunMtu: 1280, bypassDomains: ['vk.com'] },
      false,
      'core',
    );

    const mtu = await screen.findByRole('textbox', { name: 'MTU туннеля' });
    await waitFor(() => expect(mtu).toHaveValue('1280'));
    fireEvent.click(
      screen.getByRole('button', { name: 'Сбросить по умолчанию' }),
    );
    expect(mtu).toHaveValue(String(DEFAULT_PERFORMANCE_SETTINGS.tunMtu));

    fireEvent.click(await screen.findByRole('button', { name: 'Сохранить' }));
    await waitFor(() =>
      expect(electronApi.setPerformanceSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          tunMtu: DEFAULT_PERFORMANCE_SETTINGS.tunMtu,
          bypassDomains: ['vk.com'],
        }),
      ),
    );
  });

  it('is read-only while connected, with the reason and a way out', async () => {
    renderNetworkPage('', {}, true, 'dns');

    expect(
      await screen.findByText(
        'Отключите VPN, чтобы изменить настройки производительности.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Google/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Отключить' })).toBeEnabled();
  });
});

describe('connection mode while connected', () => {
  it('changes the mode instead of asking to disconnect first', async () => {
    const electronApi = renderNetworkPage('', {}, true);

    expect(
      screen.getByText(
        'При выборе другого режима подключение к тому же серверу перезапустится в нём.',
      ),
    ).toBeInTheDocument();
    const tun = await screen.findByRole('radio', { name: /^Режим TUN/ });
    await waitFor(() => expect(tun).toBeEnabled());
    fireEvent.click(tun);

    await waitFor(() =>
      expect(electronApi.setConnectionMode).toHaveBeenCalledWith('tun'),
    );
  });
});

const V2RAYN: ConflictingAppView = {
  id: 'v2rayn',
  name: 'v2rayN',
  category: 'proxy',
  processes: [{ pid: 300, image: 'v2rayN.exe' }],
  services: [],
  tunnels: [],
  active: true,
};
const WARP_CONNECTED: ConflictingAppView = {
  id: 'warp',
  name: 'Cloudflare WARP',
  category: 'vpn',
  processes: [{ pid: 40, image: 'Cloudflare WARP.exe' }],
  services: [{ pid: 41, image: 'warp-svc.exe' }],
  tunnels: [
    { name: 'CloudflareWARP', description: 'Cloudflare WARP Interface Tunnel' },
  ],
  active: true,
};
const WIREGUARD_OFF: ConflictingAppView = {
  id: 'wireguard',
  name: 'WireGuard',
  category: 'vpn',
  processes: [],
  services: [{ pid: 12, image: 'wireguard.exe' }],
  tunnels: [],
  active: false,
};

describe('TUN conflict notice', () => {
  beforeEach(() => localStorage.clear());
  afterEach(cleanup);

  function check(overrides: Partial<TunConflictCheck> = {}): TunConflictCheck {
    return {
      id: 1,
      scan: { supported: true, apps: [V2RAYN] },
      resolved: false,
      ...overrides,
    };
  }

  function Notice(props: {
    check: TunConflictCheck | null;
    mode?: 'tun' | 'proxy';
    onOpenDetails?: () => void;
  }) {
    return (
      <TunConflictNotice
        check={props.check}
        connectionMode={props.mode ?? 'tun'}
        onOpenDetails={props.onOpenDetails ?? (() => undefined)}
      />
    );
  }

  it('sums up what is in TUN’s way in one line and links to diagnostics', () => {
    const onOpenDetails = vi.fn();
    render(
      <Notice
        check={check({
          scan: {
            supported: true,
            apps: [V2RAYN, WIREGUARD_OFF, WARP_CONNECTED],
          },
        })}
        onOpenDetails={onOpenDetails}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Могут мешать TUN: v2rayN, Cloudflare WARP',
    );
    expect(screen.queryByText(/WireGuard/)).toBeNull();
    // Closing lives on the diagnostics page.
    expect(screen.queryByRole('button', { name: 'Закрыть' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Подробнее' }));
    expect(onOpenDetails).toHaveBeenCalledTimes(1);
  });

  it('says nothing about a VPN that is installed but switched off (#112)', () => {
    const { container } = render(
      <Notice
        check={check({ scan: { supported: true, apps: [WIREGUARD_OFF] } })}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('stays hidden while the scan runs, when nothing is found, and outside TUN', () => {
    const { rerender, container } = render(
      <Notice check={check({ scan: null })} />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(<Notice check={check({ scan: { supported: true, apps: [] } })} />);
    expect(container).toBeEmptyDOMElement();

    rerender(<Notice check={check()} mode="proxy" />);
    expect(container).toBeEmptyDOMElement();

    rerender(<Notice check={null} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('remembers hiding until another app gets in the way', () => {
    const first = render(<Notice check={check()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Скрыть' }));
    expect(screen.queryByRole('alert')).toBeNull();
    first.unmount();

    // The next attempt, even in a new window, finds the same app: still quiet.
    const second = render(<Notice check={check({ id: 2 })} />);
    expect(screen.queryByRole('alert')).toBeNull();

    second.rerender(
      <Notice
        check={check({
          id: 3,
          scan: { supported: true, apps: [V2RAYN, WARP_CONNECTED] },
        })}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent(
      'v2rayN, Cloudflare WARP',
    );
  });

  it('confirms a closed app until hidden for that attempt', () => {
    const resolved = (id: number) =>
      check({ id, scan: { supported: true, apps: [] }, resolved: true });
    const { rerender } = render(<Notice check={resolved(1)} />);
    expect(
      screen.getByText('Готово — переподключитесь, чтобы поднять TUN.'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Скрыть' }));
    expect(screen.queryByRole('status')).toBeNull();

    rerender(<Notice check={resolved(2)} />);
    expect(screen.getByRole('status')).toBeInTheDocument();
  });
});

describe('conflicting apps on the diagnostics page', () => {
  afterEach(cleanup);

  function renderPanel(
    apps: ConflictingAppView[],
    onCloseApp: (id: string) => void = () => undefined,
  ) {
    return render(
      <ConflictingAppsPanel
        scan={{ supported: true, apps }}
        scanning={false}
        error={null}
        closingIds={new Set()}
        failedIds={new Set()}
        onCloseApp={onCloseApp}
        onRescan={() => undefined}
      />,
    );
  }

  it('lists what is in the way first, then what is idle', () => {
    const onCloseApp = vi.fn();
    renderPanel([WIREGUARD_OFF, V2RAYN, WARP_CONNECTED], onCloseApp);

    expect(screen.getByText('Эти программы мешают TUN')).toBeInTheDocument();
    const rows = screen.getAllByRole('listitem');
    expect(
      rows.map(
        (row) =>
          within(row).getByText(/^(v2rayN|Cloudflare WARP|WireGuard)$/)
            .textContent,
      ),
    ).toEqual(['v2rayN', 'Cloudflare WARP', 'WireGuard']);
    expect(
      within(rows[1]).getByText(
        'Весь трафик идёт через адаптер «CloudflareWARP» — отключите VPN в самой программе.',
      ),
    ).toBeInTheDocument();
    expect(
      within(rows[2]).getByText('VPN выключен — сейчас не мешает.'),
    ).toBeInTheDocument();

    // Closing WARP's window would leave its tunnel up: it is switched off in
    // the app instead.
    expect(screen.getAllByRole('button', { name: 'Закрыть' })).toHaveLength(1);
    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Закрыть' }));
    expect(onCloseApp).toHaveBeenCalledWith('v2rayn');
  });

  it('calls idle apps harmless instead of raising an alarm', () => {
    renderPanel([WIREGUARD_OFF]);

    expect(screen.queryByRole('alert')).toBeNull();
    expect(
      screen.getByText(
        'Включённых VPN и прокси, которые мешают TUN, не найдено.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('WireGuard')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Закрыть' })).toBeNull();
  });
});
