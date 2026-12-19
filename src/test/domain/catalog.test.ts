import { describe, expect, it, vi } from 'vitest';
import { createSubscriptionRefreshManager } from '@/main/ipc/subscriptionRefresh';
import {
  findSelectedServerSuccessor,
  preserveActiveServerIfNeeded,
} from '@/main/ipc/refreshUtils';
import { parseDirectLinksFromText } from '@/main/services/subscription/linkParsing';
import { applyPingOverlay, collectPingOverlay } from '@/shared/pingOverlay';
import { uniqueCatalogServers } from '@/shared/serverIdentity';
import {
  activeServerIdFromState,
  type ConnectionState,
} from '@/main/domain/connection/ConnectionState';
import type { Subscription, VlessConfig } from '@/shared/types';
import { makeServer, makeSubscription } from '@/test/factories';

function createRefresh(overrides: Partial<any> = {}) {
  const server = makeServer({ uuid: 'server-1' });
  const deps = {
    getWindow: vi.fn(() => null),
    configService: {
      getSelectedServerId: vi.fn(() => null),
      setSelectedServerId: vi.fn(),
    },
    subscriptionRepository: {
      list: vi.fn(() => [makeSubscription()]),
      getManualLinks: vi.fn(() => ''),
    },
    serverRepository: {
      list: vi.fn(() => []),
      saveAll: vi.fn(),
    },
    subscriptionService: {
      fetchAndParseDetailed: vi.fn(async () => ({ configs: [server] })),
      parseDirectLinksFromText: vi.fn(() => []),
    },
    connectionManager: {
      getConnectionState: vi.fn(() => ({ type: 'disconnected' })),
      reconcileActiveServer: vi.fn(() => null),
    },
    notifyStateChanged: vi.fn(),
    ...overrides,
  };
  return { deps, manager: createSubscriptionRefreshManager(deps) };
}

/** Refresh over a catalog, selection and session that keep their state. */
function createStatefulRefresh(options: {
  servers?: VlessConfig[];
  fetch: () => VlessConfig[];
  subscriptions?: Subscription[];
  pendingTunReconnect?: () => string | null;
}) {
  const state = {
    servers: options.servers ?? [],
    selected: null as string | null,
    session: { type: 'disconnected' } as ConnectionState,
  };
  const liveId = () => activeServerIdFromState(state.session);
  const { manager } = createRefresh({
    configService: {
      getSelectedServerId: () => state.selected,
      setSelectedServerId: (id: string | null) => {
        state.selected = id;
      },
      peekPendingTunReconnect: () => options.pendingTunReconnect?.() ?? null,
    },
    subscriptionRepository: {
      list: () => options.subscriptions ?? [makeSubscription()],
      getManualLinks: () => '',
    },
    serverRepository: {
      list: () => state.servers,
      saveAll: (servers: VlessConfig[]) => {
        state.servers = servers;
      },
    },
    subscriptionService: {
      fetchAndParseDetailed: async () => ({ configs: options.fetch() }),
      parseDirectLinksFromText,
    },
    connectionManager: {
      getConnectionState: () => state.session,
      reconcileActiveServer: liveId,
    },
  });
  const ids = () => state.servers.map((server) => server.uuid);
  return { manager, state, ids };
}

const SUB_LINK =
  'vless://3c1a510c-3862-4e0f-b007-786b0146fc14@sub.example.org:443?type=tcp&security=tls&sni=sub.example.org#Sub';
const MANUAL_LINK =
  'vless://11111111-2222-4333-8444-555555555555@manual.example.org:443?type=tcp&security=tls&sni=manual.example.org#Manual';

describe('catalog refresh', () => {
  it('persists refreshed servers without catalog pings', async () => {
    const { deps, manager } = createRefresh();

    const result = await manager.queueRefreshAllSubscriptions('');

    expect(result.configCount).toBe(1);
    expect(deps.serverRepository.saveAll).toHaveBeenCalledWith([
      expect.objectContaining({ uuid: 'server-1', ping: null }),
    ]);
    expect(deps.notifyStateChanged).toHaveBeenCalledTimes(1);
  });

  it('drops configs of a subscription disabled while refresh was in flight', async () => {
    const subscription = makeSubscription();
    let fetchStarted = false;
    const { deps, manager } = createRefresh({
      subscriptionRepository: {
        list: vi.fn(() =>
          fetchStarted ? [{ ...subscription, enabled: false }] : [subscription],
        ),
        getManualLinks: vi.fn(() => ''),
      },
      subscriptionService: {
        fetchAndParseDetailed: vi.fn(async () => {
          fetchStarted = true;
          return { configs: [makeServer({ uuid: 'server-1' })] };
        }),
        parseDirectLinksFromText: vi.fn(() => []),
      },
    });

    const result = await manager.queueRefreshAllSubscriptions('');

    expect(result.configCount).toBe(0);
    expect(deps.serverRepository.saveAll).not.toHaveBeenCalled();
  });

  it('removes legacy placeholder notices when HWID prevents a refresh', async () => {
    const subscription = makeSubscription({ sendHwid: true });
    const notice = makeServer({
      uuid: 'notice',
      address: '0.0.0.0',
      port: 1,
      source: 'subscription',
      subscriptionId: subscription.id,
    });
    const { deps, manager } = createRefresh({
      subscriptionRepository: {
        list: vi.fn(() => [subscription]),
        getManualLinks: vi.fn(() => ''),
      },
      serverRepository: { list: vi.fn(() => [notice]), saveAll: vi.fn() },
      subscriptionService: {
        fetchAndParseDetailed: vi.fn(async () => {
          throw new Error('device limit');
        }),
        parseDirectLinksFromText: vi.fn(() => []),
      },
    });
    const result = await manager.queueRefreshAllSubscriptions('');
    expect(result).toMatchObject({
      configCount: 0,
      subscriptionErrors: { [subscription.id]: 'device limit' },
    });
    expect(deps.subscriptionService.fetchAndParseDetailed).toHaveBeenCalledWith(
      subscription.url,
      { sendHwid: true },
    );
    expect(deps.serverRepository.saveAll).toHaveBeenCalledWith([]);
  });

  it('does not talk to the renderer window when refresh fails', async () => {
    const { deps, manager } = createRefresh({
      subscriptionService: {
        fetchAndParseDetailed: vi.fn(async () => {
          throw new Error('offline');
        }),
        parseDirectLinksFromText: vi.fn(() => []),
      },
    });

    await expect(
      manager.queueRefreshAllSubscriptions(''),
    ).resolves.toMatchObject({ configCount: 0 });
    manager.reportSubscriptionRefreshIssue('offline');

    expect(deps.getWindow).not.toHaveBeenCalled();
    expect(deps.notifyStateChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps a live session server omitted by refresh', async () => {
    const live = makeServer({ uuid: 'live', address: '9.9.9.9', name: 'Live' });
    const next = makeServer({ uuid: 'new', address: '1.2.3.4', name: 'New' });
    const { deps, manager } = createRefresh({
      serverRepository: {
        list: vi.fn(() => [live]),
        saveAll: vi.fn(),
      },
      subscriptionService: {
        fetchAndParseDetailed: vi.fn(async () => ({ configs: [next] })),
        parseDirectLinksFromText: vi.fn(() => []),
      },
      connectionManager: {
        getConnectionState: vi.fn(() => ({
          type: 'connected',
          serverId: 'live',
          mode: 'proxy',
        })),
        reconcileActiveServer: vi.fn(() => 'live'),
      },
    });

    await manager.queueRefreshAllSubscriptions('');

    expect(deps.serverRepository.saveAll).toHaveBeenCalledWith([
      expect.objectContaining({ uuid: 'live' }),
      expect.objectContaining({ uuid: 'new' }),
    ]);
    expect(deps.configService.setSelectedServerId).toHaveBeenCalledWith('live');
  });

  it('reapplies ping by fingerprint after uuid rotation and remaps the live session', async () => {
    const previous = makeServer({
      uuid: 'old-id',
      name: 'Frankfurt',
      address: '1.2.3.4',
      ping: 42,
      pingTime: 100,
    });
    const rotated = makeServer({
      uuid: 'new-id',
      name: 'Frankfurt',
      address: '1.2.3.4',
    });
    const { deps, manager } = createRefresh({
      serverRepository: {
        list: vi.fn(() => [previous]),
        saveAll: vi.fn(),
      },
      subscriptionService: {
        fetchAndParseDetailed: vi.fn(async () => ({ configs: [rotated] })),
        parseDirectLinksFromText: vi.fn(() => []),
      },
      connectionManager: {
        getConnectionState: vi.fn(() => ({
          type: 'connected',
          serverId: 'old-id',
          mode: 'proxy',
        })),
        reconcileActiveServer: vi.fn(() => 'new-id'),
      },
    });

    await manager.queueRefreshAllSubscriptions('');

    expect(deps.connectionManager.reconcileActiveServer).toHaveBeenCalled();
    expect(deps.configService.setSelectedServerId).toHaveBeenCalledWith(
      'new-id',
    );
    expect(deps.serverRepository.saveAll).toHaveBeenCalledWith([
      expect.objectContaining({ uuid: 'new-id', ping: 42, pingStale: true }),
    ]);
  });

  it('does not keep a selected server the subscription stopped serving (#113)', async () => {
    // 3x-ui hands out a random REALITY shortId on every subscription fetch.
    const link = (sid: string) =>
      `vless://3c1a510c-3862-4e0f-b007-786b0146fc14@vpn.example.org:443?type=xhttp&security=reality&sni=www.example.com&fp=chrome&pbk=AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg&sid=${sid}#My`;
    const sids = ['fdd5', '0154a7', 'c8'];
    let fetches = 0;
    const { manager, state } = createStatefulRefresh({
      fetch: () => parseDirectLinksFromText(link(sids[fetches++]!)),
    });

    await manager.queueRefreshAllSubscriptions('');
    // Picked (or connected and disconnected again): selected, not live.
    state.selected = state.servers[0]!.uuid;

    for (const sid of sids.slice(1)) {
      await manager.queueRefreshAllSubscriptions('');
      expect(state.servers.map((server) => server.sid)).toEqual([sid]);
      expect(state.selected).toBe(state.servers[0]!.uuid);
    }
  });

  it('removes a selected manual server once its link is gone', async () => {
    const { manager, state, ids } = createStatefulRefresh({
      fetch: () => parseDirectLinksFromText(SUB_LINK),
    });
    await manager.queueRefreshAllSubscriptions(MANUAL_LINK);
    const manualId = state.servers.find((s) => s.source === 'manual')!.uuid;
    state.selected = manualId;

    await manager.queueRefreshAllSubscriptions('');

    expect(ids()).not.toContain(manualId);
    expect(state.selected).toBeNull();
  });

  it('drops the row kept for a live session once that session ends', async () => {
    const { manager, state, ids } = createStatefulRefresh({
      fetch: () => parseDirectLinksFromText(SUB_LINK),
    });
    await manager.queueRefreshAllSubscriptions(MANUAL_LINK);
    const manualId = state.servers.find((s) => s.source === 'manual')!.uuid;
    state.session = { type: 'connected', serverId: manualId, mode: 'proxy' };

    // The link is removed while the tunnel runs through it.
    await manager.queueRefreshAllSubscriptions('');
    expect(ids()).toContain(manualId);
    await manager.dropRowKeptForEndedSession();
    expect(ids()).toContain(manualId);

    state.session = { type: 'disconnected' };
    await manager.dropRowKeptForEndedSession();

    expect(ids()).not.toContain(manualId);
    expect(ids()).toHaveLength(1);
    expect(state.selected).toBeNull();
  });

  it('leaves that row to an elevated relaunch that resumes it', async () => {
    let manualId = '';
    const { manager, state, ids } = createStatefulRefresh({
      fetch: () => parseDirectLinksFromText(SUB_LINK),
      pendingTunReconnect: () => manualId,
    });
    await manager.queueRefreshAllSubscriptions(MANUAL_LINK);
    manualId = state.servers.find((s) => s.source === 'manual')!.uuid;
    state.session = { type: 'connected', serverId: manualId, mode: 'tun' };
    await manager.queueRefreshAllSubscriptions('');

    state.session = { type: 'disconnected' };
    await manager.dropRowKeptForEndedSession();

    expect(ids()).toContain(manualId);
  });

  it('empties the catalog when manual links alone yield no server', async () => {
    const { manager, state } = createStatefulRefresh({
      subscriptions: [],
      fetch: () => [],
    });
    await manager.queueRefreshAllSubscriptions(MANUAL_LINK);
    expect(state.servers).toHaveLength(1);

    // The link was deleted, a note was left in the field.
    const result = await manager.queueRefreshAllSubscriptions('my server');

    expect(result.configCount).toBe(0);
    expect(state.servers).toEqual([]);
  });

  it('keeps the catalog when an enabled subscription comes back empty', async () => {
    let configs = parseDirectLinksFromText(SUB_LINK);
    const { manager, state } = createStatefulRefresh({ fetch: () => configs });
    await manager.queueRefreshAllSubscriptions('');

    configs = [];
    const result = await manager.queueRefreshAllSubscriptions('');

    expect(result.configCount).toBe(0);
    expect(state.servers).toHaveLength(1);
  });

  it('clears a selection the refresh leaves without a single successor', async () => {
    const picked = makeServer({
      uuid: 'picked',
      sni: 'a.example',
      source: 'subscription',
      subscriptionId: 'sub-1',
    });
    const { deps, manager } = createRefresh({
      configService: {
        getSelectedServerId: vi.fn(() => 'picked'),
        setSelectedServerId: vi.fn(),
      },
      serverRepository: {
        list: vi.fn(() => [picked]),
        saveAll: vi.fn(),
      },
      subscriptionService: {
        fetchAndParseDetailed: vi.fn(async () => ({
          configs: [
            makeServer({ uuid: 'b', sni: 'b.example' }),
            makeServer({ uuid: 'c', sni: 'c.example' }),
          ],
        })),
        parseDirectLinksFromText: vi.fn(() => []),
      },
    });

    await manager.queueRefreshAllSubscriptions('');

    expect(deps.serverRepository.saveAll).toHaveBeenCalledWith([
      expect.objectContaining({ uuid: 'b' }),
      expect.objectContaining({ uuid: 'c' }),
    ]);
    expect(deps.configService.setSelectedServerId).toHaveBeenCalledWith(null);
  });
});

describe('preserve live/selected catalog identity', () => {
  it('keeps the live session server when refresh omits it', () => {
    const live = makeServer({ uuid: 'live', name: 'Live', address: '9.9.9.9' });
    const next = makeServer({ uuid: 'new', name: 'New', address: '1.2.3.4' });

    expect(
      preserveActiveServerIfNeeded([next], [live, next], 'live').map(
        (server) => server.uuid,
      ),
    ).toEqual(['live', 'new']);
  });

  it('does not invent a live server from empty session state', () => {
    const next = makeServer({ uuid: 'new' });
    expect(preserveActiveServerIfNeeded([next], [next], null)).toEqual([next]);
  });

  it('carries a dropped selection to the only row at its endpoint', () => {
    const picked = makeServer({
      uuid: 'picked',
      sid: 'aa',
      subscriptionId: 's',
    });
    const next = makeServer({ uuid: 'next', sid: 'bb', subscriptionId: 's' });
    const elsewhere = makeServer({
      uuid: 'elsewhere',
      address: '1.2.3.4',
      subscriptionId: 's',
    });

    expect(findSelectedServerSuccessor([elsewhere, next], picked)?.uuid).toBe(
      'next',
    );
  });

  it('prefers the identical server over endpoint siblings', () => {
    const picked = makeServer({ uuid: 'old-id', name: 'A', sni: 'a.example' });
    const sibling = makeServer({
      uuid: 'sibling',
      name: 'A',
      sni: 'b.example',
    });
    const rotated = makeServer({ uuid: 'new-id', name: 'A', sni: 'a.example' });

    expect(findSelectedServerSuccessor([sibling, rotated], picked)?.uuid).toBe(
      'new-id',
    );
  });

  it('does not guess a successor among several or across subscriptions', () => {
    const picked = makeServer({
      uuid: 'picked',
      sni: 'a.example',
      subscriptionId: 's',
    });

    expect(
      findSelectedServerSuccessor(
        [
          makeServer({ uuid: 'b', sni: 'b.example', subscriptionId: 's' }),
          makeServer({ uuid: 'c', sni: 'c.example', subscriptionId: 's' }),
        ],
        picked,
      ),
    ).toBeNull();
    expect(
      findSelectedServerSuccessor(
        [makeServer({ uuid: 'b', sni: 'b.example', subscriptionId: 'other' })],
        picked,
      ),
    ).toBeNull();
  });

  it('does not duplicate a live server already represented by fingerprint', () => {
    const live = makeServer({
      uuid: 'old-id',
      name: 'Frankfurt',
      address: '1.2.3.4',
    });
    const rotated = makeServer({
      uuid: 'new-id',
      name: 'Frankfurt',
      address: '1.2.3.4',
    });

    expect(
      preserveActiveServerIfNeeded([rotated], [live], 'old-id').map(
        (server) => server.uuid,
      ),
    ).toEqual(['new-id']);
  });

  it('does not treat a CDN sibling as the same live catalog row', () => {
    const live = makeServer({
      uuid: 'old-id',
      address: '1.2.3.4',
      sni: 'a.example',
    });
    const sibling = makeServer({
      uuid: 'new-id',
      address: '1.2.3.4',
      sni: 'b.example',
    });

    expect(
      preserveActiveServerIfNeeded([sibling], [live], 'old-id').map(
        (server) => server.uuid,
      ),
    ).toEqual(['old-id', 'new-id']);
  });
});

describe('ping overlay', () => {
  it('reapplies ping by uuid, then by fingerprint after uuid rotation', () => {
    const stored = [
      makeServer({
        uuid: 'old-id',
        name: 'Frankfurt',
        address: '1.2.3.4',
        sni: 'a.example',
        ping: 18,
        pingTime: 50,
      }),
    ];
    const refreshed = [
      makeServer({
        uuid: 'new-id',
        name: 'Frankfurt',
        address: '1.2.3.4',
        sni: 'a.example',
      }),
      makeServer({ uuid: 'other', address: '8.8.8.8' }),
    ];

    const merged = applyPingOverlay(refreshed, collectPingOverlay(stored));

    expect(merged[0]).toMatchObject({
      uuid: 'new-id',
      ping: 18,
      pingStale: true,
    });
    expect(merged[1]).toMatchObject({
      uuid: 'other',
      ping: null,
      pingStale: false,
    });
  });

  it('does not copy ping between nodes that only share host:port', () => {
    const stored = [
      makeServer({
        uuid: 'cdn-a',
        address: '1.2.3.4',
        sni: 'a.example',
        ping: 18,
        pingTime: 50,
      }),
    ];
    const refreshed = [
      makeServer({ uuid: 'cdn-b', address: '1.2.3.4', sni: 'b.example' }),
    ];

    const merged = applyPingOverlay(refreshed, collectPingOverlay(stored));

    expect(merged[0]).toMatchObject({
      uuid: 'cdn-b',
      ping: null,
      pingStale: false,
    });
  });

  it('keeps ping after catalog uuid disambiguation of distinct rows', () => {
    const stored = [
      makeServer({
        uuid: 'dup',
        name: 'Germany',
        sni: 'de.example',
        ping: 22,
        pingTime: 9,
      }),
      makeServer({
        uuid: 'dup',
        name: 'Netherlands',
        sni: 'nl.example',
        ping: 41,
        pingTime: 10,
      }),
    ];
    const unique = uniqueCatalogServers(stored);

    expect(unique).toHaveLength(2);
    expect(unique[0]).toMatchObject({ name: 'Germany', ping: 22 });
    expect(unique[1]).toMatchObject({ name: 'Netherlands', ping: 41 });
    expect(unique[1]?.uuid).not.toBe(unique[0]?.uuid);
  });

  it('keeps a fresh measurement fresh when the same uuid survives a refresh', () => {
    const stored = [
      makeServer({ uuid: 'same', ping: 18, pingTime: 50, pingStale: false }),
      makeServer({ uuid: 'carried', ping: 25, pingTime: 40, pingStale: true }),
    ];
    const refreshed = [
      makeServer({ uuid: 'same' }),
      makeServer({ uuid: 'carried' }),
    ];

    const merged = applyPingOverlay(refreshed, collectPingOverlay(stored));

    // Same uuid = same endpoint and transport: the figure is as good as it was.
    expect(merged[0]).toMatchObject({
      ping: 18,
      pingTime: 50,
      pingStale: false,
    });
    // A last-known value stays last-known until a pass confirms it.
    expect(merged[1]).toMatchObject({
      ping: 25,
      pingTime: 40,
      pingStale: true,
    });
  });
});
