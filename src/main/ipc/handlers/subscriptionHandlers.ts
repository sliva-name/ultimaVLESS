import { IpcMainInvokeEvent, ipcMain } from 'electron';
import {
  AddSubscriptionResult,
  IPC_INVOKE_CHANNELS,
  SaveManualLinksResult,
} from '@/shared/ipc';
import {
  isYandexSubscriptionProxy,
  YANDEX_TRANSLATED_MOBILE_LIST_URL,
} from '@/shared/subscriptionUrls';
import { HWID_PROXY_ERROR } from '@/main/services/subscription/hwidResponse';
import { logger } from '@/main/services/LoggerService';
import {
  HAPP_ENCRYPTED_LINK_ERROR,
  containsHappEncryptedLink,
} from '@/main/services/subscription/linkParsing';
import type { SnapshotReason } from '@/main/runtime/SnapshotPublisher';
import { IpcDependencies } from '@/main/ipc/dependencies';
import type { RefreshSubscriptionResult } from '@/main/ipc/subscriptionRefresh';
import {
  normalizeAddSubscriptionPayload,
  normalizeManualLinks,
  normalizeUpdateSubscriptionPayload,
  redactUrl,
} from '@/main/ipc/validators';

interface RegisterSubscriptionHandlersParams {
  deps: IpcDependencies;
  assertTrustedSender: (event: IpcMainInvokeEvent) => void;
  notifySnapshot: (reason?: SnapshotReason) => void;
  queueRefreshAllSubscriptions: (
    manualLinks: string,
  ) => Promise<RefreshSubscriptionResult>;
  restartAutoRefreshTimer: () => void;
}

export function registerSubscriptionHandlers({
  deps,
  assertTrustedSender,
  notifySnapshot,
  queueRefreshAllSubscriptions,
  restartAutoRefreshTimer,
}: RegisterSubscriptionHandlersParams): void {
  ipcMain.handle(
    IPC_INVOKE_CHANNELS.addSubscription,
    async (event: IpcMainInvokeEvent, payload: unknown) => {
      assertTrustedSender(event);
      const { name, url, sendHwid } = normalizeAddSubscriptionPayload(payload);
      if (sendHwid && isYandexSubscriptionProxy(url))
        throw new Error(HWID_PROXY_ERROR);
      logger.info('IPC', 'add-subscription', {
        name,
        redactedUrl: redactUrl(url),
      });

      const sub = deps.subscriptionRepository.add({
        name,
        url,
        enabled: true,
        sendHwid,
      });
      notifySnapshot('subscriptions');

      const manualLinks = deps.subscriptionRepository.getManualLinks();
      const result = await queueRefreshAllSubscriptions(manualLinks);

      // Roll back when the new subscription produced no configs at all —
      // keeping a dead subscription would only spam auto-refresh with errors.
      const newSubscriptionServers = deps.serverRepository
        .list()
        .filter((s) => s.subscriptionId === sub.id);
      if (newSubscriptionServers.length === 0) {
        deps.subscriptionRepository.remove(sub.id);
        notifySnapshot('subscriptions');
        restartAutoRefreshTimer();
        return {
          ok: false,
          configCount: 0,
          error:
            result.subscriptionErrors?.[sub.id] ||
            result.reason ||
            'No valid configuration links were found in the subscription',
          subscriptionId: sub.id,
        } as AddSubscriptionResult & { subscriptionId: string };
      }

      restartAutoRefreshTimer();
      return {
        ok: true,
        configCount: result.configCount,
        subscriptionId: sub.id,
      } as AddSubscriptionResult & { subscriptionId: string };
    },
  );

  ipcMain.handle(
    IPC_INVOKE_CHANNELS.updateSubscription,
    async (event: IpcMainInvokeEvent, payload: unknown) => {
      assertTrustedSender(event);
      const { id, patch } = normalizeUpdateSubscriptionPayload(payload);
      logger.info('IPC', 'update-subscription', { id });

      const current = deps.subscriptionRepository
        .list()
        .find((sub) => sub.id === id);
      if (
        patch.sendHwid === true &&
        current &&
        isYandexSubscriptionProxy(patch.url ?? current.url)
      ) {
        throw new Error(HWID_PROXY_ERROR);
      }
      const updated = deps.subscriptionRepository.update(id, patch);
      if (!updated) {
        throw new Error(`Subscription not found: ${id}`);
      }
      notifySnapshot('subscriptions');

      if (patch.enabled === false) {
        const existing = deps.serverRepository.list();
        const without = existing.filter((s) => s.subscriptionId !== id);
        deps.serverRepository.saveAll(without);
        notifySnapshot('subscriptions');
        restartAutoRefreshTimer();
      } else if (
        updated.enabled &&
        (patch.url !== undefined ||
          patch.enabled === true ||
          patch.sendHwid !== undefined)
      ) {
        const manualLinks = deps.subscriptionRepository.getManualLinks();
        const result = await queueRefreshAllSubscriptions(manualLinks);
        restartAutoRefreshTimer();
        const error = result.subscriptionErrors?.[id];
        if (error) throw new Error(error);
      }

      return true;
    },
  );

  ipcMain.handle(
    IPC_INVOKE_CHANNELS.deleteSubscription,
    async (event: IpcMainInvokeEvent, payload: unknown) => {
      assertTrustedSender(event);
      if (!payload || typeof payload !== 'object') {
        throw new Error('Invalid payload');
      }
      const id = (payload as Record<string, unknown>).id;
      if (typeof id !== 'string' || !id.trim()) {
        throw new Error('Subscription id is required');
      }

      logger.info('IPC', 'delete-subscription', { id });
      deps.subscriptionRepository.remove(id);

      const existing = deps.serverRepository.list();
      const without = existing.filter((s) => s.subscriptionId !== id);
      deps.serverRepository.saveAll(without);
      notifySnapshot('subscriptions');

      restartAutoRefreshTimer();
      return true;
    },
  );

  ipcMain.handle(
    IPC_INVOKE_CHANNELS.refreshSubscriptions,
    async (event: IpcMainInvokeEvent) => {
      assertTrustedSender(event);
      logger.info('IPC', 'refresh-subscriptions');
      const manualLinks = deps.subscriptionRepository.getManualLinks();
      const result = await queueRefreshAllSubscriptions(manualLinks);
      return {
        ok: result.configCount > 0,
        configCount: result.configCount,
        error:
          result.reason ??
          (result.partialErrors?.length
            ? result.partialErrors.join('; ')
            : undefined),
      };
    },
  );

  ipcMain.handle(
    IPC_INVOKE_CHANNELS.importMobileWhiteListSubscription,
    async (event: IpcMainInvokeEvent) => {
      assertTrustedSender(event);
      const existing = deps.subscriptionRepository.list();
      const alreadyExists = existing.find(
        (s) => s.url === YANDEX_TRANSLATED_MOBILE_LIST_URL,
      );
      if (!alreadyExists) {
        deps.subscriptionRepository.add({
          name: 'Mobile Whitelist',
          url: YANDEX_TRANSLATED_MOBILE_LIST_URL,
          enabled: true,
        });
        notifySnapshot('subscriptions');
      }

      const manualLinks = deps.subscriptionRepository.getManualLinks();
      const result = await queueRefreshAllSubscriptions(manualLinks);
      restartAutoRefreshTimer();

      if (result.configCount === 0) {
        return {
          ok: false,
          configCount: 0,
          error: result.reason || 'No valid configuration links were found',
        };
      }
      return { ok: true, configCount: result.configCount };
    },
  );

  ipcMain.handle(
    IPC_INVOKE_CHANNELS.saveManualLinks,
    async (event: IpcMainInvokeEvent, payload: unknown) => {
      assertTrustedSender(event);
      const manualLinks = normalizeManualLinks(payload);
      logger.info('IPC', 'save-manual-links', {
        hasManualLinks: !!manualLinks.trim(),
      });

      deps.subscriptionRepository.setManualLinks(manualLinks);
      const result = await queueRefreshAllSubscriptions(manualLinks);
      restartAutoRefreshTimer();

      // The other links in the text still apply; only the Happ one cannot.
      if (containsHappEncryptedLink(manualLinks)) {
        return {
          ok: false,
          configCount: result.configCount,
          error: HAPP_ENCRYPTED_LINK_ERROR,
        } as SaveManualLinksResult;
      }
      if (result.configCount === 0 && !!manualLinks.trim()) {
        return {
          ok: false,
          configCount: 0,
          error: result.reason || 'No valid configs found in manual links',
        } as SaveManualLinksResult;
      }
      return {
        ok: true,
        configCount: result.configCount,
      } as SaveManualLinksResult;
    },
  );

  ipcMain.handle(
    IPC_INVOKE_CHANNELS.getManualLinks,
    (event: IpcMainInvokeEvent) => {
      assertTrustedSender(event);
      return deps.subscriptionRepository.getManualLinks();
    },
  );
}
