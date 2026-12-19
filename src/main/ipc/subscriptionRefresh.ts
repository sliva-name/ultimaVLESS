import { BrowserWindow } from 'electron';
import { VlessConfig } from '@/shared/types';
import { getServerDedupKey } from '@/shared/serverIdentity';
import { applyPingOverlay, collectPingOverlay } from '@/shared/pingOverlay';
import { logger } from '@/main/services/LoggerService';
import { PerfTimer } from '@/shared/perfMetrics';
import type { ServerRepository } from '@/main/domain/server/ServerRepository';
import type { SubscriptionRepository } from '@/main/domain/subscription/SubscriptionRepository';
import {
  activeServerIdFromState,
  type ConnectionState,
} from '@/main/domain/connection/ConnectionState';
import {
  findSelectedServerSuccessor,
  preserveActiveServerIfNeeded,
} from './refreshUtils';
import { redactUrl } from './validators';
import { isPlaceholderSubscriptionServer } from '@/main/services/subscription/hwidResponse';

export type RefreshSubscriptionResult = {
  configCount: number;
  reason?: string;
  partialErrors?: string[];
  subscriptionErrors?: Record<string, string>;
};

interface SubscriptionRefreshManagerDeps {
  getWindow: () => BrowserWindow | null;
  subscriptionRepository: Pick<
    SubscriptionRepository,
    'list' | 'getManualLinks'
  >;
  serverRepository: Pick<ServerRepository, 'list' | 'saveAll'>;
  configService: {
    getSelectedServerId: () => string | null;
    setSelectedServerId: (serverId: string | null) => void;
    /** Server an elevated relaunch is about to resume in TUN mode. */
    peekPendingTunReconnect?: () => string | null;
  };
  subscriptionService: {
    fetchAndParseDetailed: (
      url: string,
      options?: { sendHwid?: boolean },
    ) => Promise<{ configs: VlessConfig[] }>;
    parseDirectLinksFromText: (text: string) => VlessConfig[];
  };
  connectionManager: {
    getConnectionState: () => ConnectionState;
    reconcileActiveServer: (
      nextServers: VlessConfig[],
      previousServers: VlessConfig[],
    ) => string | null;
  };
  notifyStateChanged?: () => void;
  /** Fired after a refresh wrote a new catalog to the repository. */
  onCatalogRefreshed?: () => void;
}

const AUTO_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
const MAX_CONCURRENT_SUBSCRIPTION_FETCHES = 4;

const activeAutoRefreshStoppers = new Set<() => void>();

/** Stops the auto-refresh timer of every created manager (app shutdown). */
export function stopAllSubscriptionAutoRefreshTimers(): void {
  for (const stop of activeAutoRefreshStoppers) {
    stop();
  }
}

export function createSubscriptionRefreshManager(
  deps: SubscriptionRefreshManagerDeps,
) {
  let refreshQueue: Promise<unknown> = Promise.resolve();
  let autoRefreshTimer: NodeJS.Timeout | null = null;
  // The row the last refresh kept only because the session was live on it.
  let rowKeptForLiveSession: string | null = null;

  const notifyStateChanged = () => {
    deps.notifyStateChanged?.();
  };

  /**
   * The selected row left the catalog: select the same server under a new
   * uuid or its only successor at that endpoint, else nothing.
   */
  const moveSelectionOffDroppedRow = (
    selectedId: string | null,
    previousServers: VlessConfig[],
    nextServers: VlessConfig[],
  ): void => {
    if (
      !selectedId ||
      nextServers.some((server) => server.uuid === selectedId)
    ) {
      return;
    }
    const oldServer = previousServers.find(
      (server) => server.uuid === selectedId,
    );
    const successor = oldServer
      ? findSelectedServerSuccessor(nextServers, oldServer)
      : null;
    logger.info('IPC', 'Selected server left the catalog', {
      carriedOver: successor !== null,
    });
    deps.configService.setSelectedServerId(successor?.uuid ?? null);
  };

  const reportSubscriptionRefreshIssue = (reason: string): void => {
    const message = `Subscription update failed: ${reason}`;
    logger.warn('IPC', message);
    notifyStateChanged();
  };

  const refreshAllSubscriptions = async (
    manualLinks: string,
  ): Promise<RefreshSubscriptionResult> => {
    const refreshTimer = new PerfTimer('IPC', 'refreshAllSubscriptions');
    const subscriptions = deps.subscriptionRepository.list();
    const enabled = subscriptions.filter((s) => s.enabled);

    logger.info('IPC', 'refreshAllSubscriptions start', {
      enabledCount: enabled.length,
      hasManualLinks: !!manualLinks?.trim(),
    });

    const configs: VlessConfig[] = [];
    const partialErrorsByIndex: Array<string | null> = enabled.map(() => null);
    const failedSubscriptionIds = new Set<string>();
    const subscriptionErrors: Record<string, string> = Object.create(null);
    const subscriptionConfigsByIndex: VlessConfig[][] = enabled.map(() => []);

    let nextSubscriptionIndex = 0;
    const fetchNextSubscription = async (): Promise<void> => {
      while (nextSubscriptionIndex < enabled.length) {
        const index = nextSubscriptionIndex;
        nextSubscriptionIndex += 1;
        const sub = enabled[index];
        if (!sub) {
          return;
        }
        try {
          const result = await deps.subscriptionService.fetchAndParseDetailed(
            sub.url.trim(),
            { sendHwid: sub.sendHwid === true },
          );
          subscriptionConfigsByIndex[index] = result.configs.map((cfg) => ({
            ...cfg,
            source: 'subscription' as const,
            subscriptionId: sub.id,
          }));
          logger.info('IPC', `Fetched subscription "${sub.name}"`, {
            count: result.configs.length,
            redactedUrl: redactUrl(sub.url),
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          partialErrorsByIndex[index] = `${sub.name}: ${msg}`;
          failedSubscriptionIds.add(sub.id);
          subscriptionErrors[sub.id] = msg;
          logger.error(
            'IPC',
            `Failed to fetch subscription "${sub.name}"`,
            error,
          );
        }
      }
    };

    const workerCount = Math.min(
      MAX_CONCURRENT_SUBSCRIPTION_FETCHES,
      enabled.length,
    );
    await Promise.all(
      Array.from({ length: workerCount }, () => fetchNextSubscription()),
    );
    configs.push(...subscriptionConfigsByIndex.flat());
    const partialErrors = partialErrorsByIndex.filter(
      (msg): msg is string => msg !== null,
    );

    const effectiveManualLinksText = manualLinks.trim();
    if (effectiveManualLinksText) {
      const manualConfigs = deps.subscriptionService.parseDirectLinksFromText(
        effectiveManualLinksText,
      );
      configs.push(
        ...manualConfigs.map((cfg) => ({ ...cfg, source: 'manual' as const })),
      );
    }

    const refreshedConfigs = configs;
    logger.info('IPC', 'refreshAllSubscriptions parsed configs', {
      total: refreshedConfigs.length,
    });

    const storedServers = deps.serverRepository.list();
    // Older versions could import a provider's VLESS-shaped error notices.
    // Do not preserve these rows during a failed refresh, unlike real servers.
    const existingServers = storedServers.filter(
      (server) =>
        !(
          server.source === 'subscription' &&
          isPlaceholderSubscriptionServer(server)
        ),
    );

    let mergedConfigs = refreshedConfigs;
    if (failedSubscriptionIds.size > 0) {
      const freshKeys = new Set(refreshedConfigs.map(getServerDedupKey));
      const preservedFromFailed = existingServers.filter(
        (s) =>
          s.subscriptionId &&
          failedSubscriptionIds.has(s.subscriptionId) &&
          !freshKeys.has(getServerDedupKey(s)),
      );
      if (preservedFromFailed.length > 0) {
        logger.warn(
          'IPC',
          'Preserving servers from failed subscriptions to prevent data loss',
          {
            preserved: preservedFromFailed.length,
            failedCount: failedSubscriptionIds.size,
          },
        );
        mergedConfigs = [...refreshedConfigs, ...preservedFromFailed];
      }
    }

    const configsWithPing = applyPingOverlay(
      mergedConfigs,
      collectPingOverlay(existingServers),
    );

    // The enabled list was captured when the refresh started; the user may
    // have disabled or deleted a subscription while fetches were in flight.
    // Re-read the current subscriptions and drop configs that belong to
    // subscriptions that are no longer enabled/present.
    const enabledIdsNow = new Set(
      deps.subscriptionRepository
        .list()
        .filter((s) => s.enabled)
        .map((s) => s.id),
    );
    const currentConfigsWithPing = configsWithPing.filter(
      (cfg) =>
        cfg.source !== 'subscription' ||
        !cfg.subscriptionId ||
        enabledIdsNow.has(cfg.subscriptionId),
    );

    const selectedIdBeforeRefresh = deps.configService.getSelectedServerId();
    const liveServerId = activeServerIdFromState(
      deps.connectionManager.getConnectionState(),
    );
    const effectiveConfigs = preserveActiveServerIfNeeded(
      currentConfigsWithPing,
      existingServers,
      liveServerId,
    );
    if (
      effectiveConfigs.length !== currentConfigsWithPing.length &&
      liveServerId
    ) {
      logger.warn('IPC', 'Preserving live session server during refresh', {
        serverId: liveServerId.substring(0, 8),
      });
    }

    // An enabled subscription that came back empty may be a glitch on the
    // provider's side, so the catalog stays. Manual links are parsed here,
    // not fetched: an empty result is what the user saved, and the catalog
    // follows it.
    if (effectiveConfigs.length === 0 && enabled.length > 0) {
      if (storedServers.length !== existingServers.length) {
        deps.serverRepository.saveAll(existingServers);
        moveSelectionOffDroppedRow(
          selectedIdBeforeRefresh,
          storedServers,
          existingServers,
        );
        notifyStateChanged();
      }
      refreshTimer.end({ configCount: 0, enabledCount: enabled.length });
      return {
        configCount: 0,
        partialErrors,
        subscriptionErrors,
        reason:
          partialErrors.length > 0
            ? partialErrors.join('; ')
            : 'No valid configuration links were found',
      };
    }

    deps.serverRepository.saveAll(effectiveConfigs);
    rowKeptForLiveSession =
      effectiveConfigs.length !== currentConfigsWithPing.length
        ? liveServerId
        : null;
    const remappedLiveId = deps.connectionManager.reconcileActiveServer(
      effectiveConfigs,
      existingServers,
    );
    if (remappedLiveId) {
      deps.configService.setSelectedServerId(remappedLiveId);
    } else {
      moveSelectionOffDroppedRow(
        selectedIdBeforeRefresh,
        existingServers,
        effectiveConfigs,
      );
    }
    notifyStateChanged();
    deps.onCatalogRefreshed?.();

    refreshTimer.end({
      configCount: effectiveConfigs.length,
      enabledCount: enabled.length,
    });

    return {
      configCount: effectiveConfigs.length,
      partialErrors,
      subscriptionErrors,
    };
  };

  const queueRefreshAllSubscriptions = (
    manualLinks: string,
  ): Promise<RefreshSubscriptionResult> => {
    const job = refreshQueue.then(() => refreshAllSubscriptions(manualLinks));
    refreshQueue = job.catch(() => undefined);
    return job;
  };

  /**
   * A refresh keeps the live session's row even when no subscription or
   * manual link serves it any more. Once that session has ended, drop the
   * row at once rather than at the next refresh: manual links alone run no
   * timer, so that could be never. A row an elevated relaunch is about to
   * resume in TUN mode stays for it.
   */
  const dropRowKeptForEndedSession = (): Promise<void> => {
    const job = refreshQueue.then(() => {
      const keptId = rowKeptForLiveSession;
      if (!keptId) {
        return;
      }
      const liveId = activeServerIdFromState(
        deps.connectionManager.getConnectionState(),
      );
      if (
        liveId === keptId ||
        deps.configService.peekPendingTunReconnect?.() === keptId
      ) {
        return;
      }
      rowKeptForLiveSession = null;
      const existingServers = deps.serverRepository.list();
      const remaining = existingServers.filter(
        (server) => server.uuid !== keptId,
      );
      if (remaining.length === existingServers.length) {
        return;
      }
      logger.info('IPC', 'Dropping the row kept for an ended session', {
        serverId: keptId.substring(0, 8),
      });
      deps.serverRepository.saveAll(remaining);
      moveSelectionOffDroppedRow(
        deps.configService.getSelectedServerId(),
        existingServers,
        remaining,
      );
      notifyStateChanged();
    });
    refreshQueue = job.catch(() => undefined);
    return job.catch((error) => {
      logger.error('IPC', 'Failed to drop the row of an ended session', error);
    });
  };

  const stopAutoRefreshTimer = (): void => {
    if (autoRefreshTimer) {
      clearInterval(autoRefreshTimer);
      autoRefreshTimer = null;
      logger.info('IPC', 'Auto-refresh timer stopped');
    }
  };

  const restartAutoRefreshTimer = (): void => {
    const subscriptions = deps.subscriptionRepository.list();
    const manualLinks = deps.subscriptionRepository.getManualLinks();
    const hasInput =
      subscriptions.some((s) => s.enabled) || !!manualLinks.trim();

    stopAutoRefreshTimer();
    if (!hasInput) {
      logger.info(
        'IPC',
        'Auto-refresh timer not started: no subscription input',
      );
      return;
    }

    autoRefreshTimer = setInterval(() => {
      const latestManualLinks = deps.subscriptionRepository.getManualLinks();
      const latestSubs = deps.subscriptionRepository.list();
      const hasLatestInput =
        latestSubs.some((s) => s.enabled) || !!latestManualLinks.trim();

      if (!hasLatestInput) {
        stopAutoRefreshTimer();
        return;
      }

      void queueRefreshAllSubscriptions(latestManualLinks)
        .then((result) => {
          if (result.configCount === 0) {
            reportSubscriptionRefreshIssue(
              result.reason || 'No valid configuration links were found',
            );
          } else if (result.partialErrors && result.partialErrors.length > 0) {
            logger.warn(
              'IPC',
              'Some subscriptions failed during auto-refresh',
              {
                errors: result.partialErrors,
              },
            );
          }
        })
        .catch((error) => {
          const reason = error instanceof Error ? error.message : String(error);
          reportSubscriptionRefreshIssue(reason);
        });
    }, AUTO_REFRESH_INTERVAL_MS);

    logger.info('IPC', 'Auto-refresh timer started', {
      intervalMs: AUTO_REFRESH_INTERVAL_MS,
      subscriptionCount: subscriptions.filter((s) => s.enabled).length,
      hasManualLinks: !!manualLinks.trim(),
    });
  };

  activeAutoRefreshStoppers.add(stopAutoRefreshTimer);

  return {
    queueRefreshAllSubscriptions,
    dropRowKeptForEndedSession,
    stopAutoRefreshTimer,
    restartAutoRefreshTimer,
    reportSubscriptionRefreshIssue,
  };
}
