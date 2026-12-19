import { randomUUID } from 'crypto';
import Store from 'electron-store';
import {
  MOBILE_LIST_TURBOPAGES_DEFAULT_URL,
  MOBILE_WHITE_LIST_RAW_URL,
  YANDEX_TRANSLATED_MOBILE_LIST_URL,
} from '@/shared/subscriptionUrls';
import {
  ConnectionMode,
  DEFAULT_PERFORMANCE_SETTINGS,
  PerformanceSettings,
  Subscription,
  VlessConfig,
} from '@/shared/types';
import { redactUrl } from '@/main/utils/redactUrl';
import { logger } from '@/main/services/LoggerService';
import { type UiLanguage } from '@/shared/constants';

const LEGACY_DEFAULT_SUBSCRIPTION_URL = MOBILE_WHITE_LIST_RAW_URL;
const DEFAULT_SUBSCRIPTION_URL = YANDEX_TRANSLATED_MOBILE_LIST_URL;

export interface AppStoreSchema {
  subscriptionUrl?: string;
  subscriptions: Subscription[];
  /** Private installation seed; never included in the renderer snapshot. */
  subscriptionIdentitySeed?: string;
  manualLinksInput: string;
  servers: VlessConfig[];
  serverPings?: Record<
    string,
    { ping: number | null; pingTime?: number; pingStale?: boolean }
  >;
  /**
   * Proxy chains: server id → the id of the server it is reached through.
   * Kept apart from `servers`, which a subscription refresh rewrites.
   */
  serverChains?: Record<string, string>;
  selectedServerId: string | null;
  connectionMode: ConnectionMode;
  pendingTunReconnect: {
    serverId: string;
    createdAt: number;
  } | null;
  performanceSettings: PerformanceSettings;
  uiLanguage?: UiLanguage;
  autoSwitchingEnabled?: boolean;
  /** Set once the stored ping method has been moved to real delay. */
  realDelayDefaultApplied?: boolean;
}

let appStore: Store<AppStoreSchema> | null = null;

export function getAppStore(): Store<AppStoreSchema> {
  if (appStore) {
    return appStore;
  }
  appStore = new Store<AppStoreSchema>({
    name: 'app-config',
    cache: true,
    defaults: {
      subscriptions: [],
      manualLinksInput: '',
      servers: [],
      selectedServerId: null,
      connectionMode: 'proxy',
      pendingTunReconnect: null,
      performanceSettings: DEFAULT_PERFORMANCE_SETTINGS,
    },
  });
  migrateLegacySubscriptionUrl(appStore);
  logger.info('AppStore', 'Initialized', { path: appStore.path });
  return appStore;
}

/** Persist before sending an identifier; a failed add must reuse the same seed. */
export async function getSubscriptionIdentitySeed(): Promise<string> {
  const store = getAppStore();
  const existing = store.get('subscriptionIdentitySeed');
  if (typeof existing === 'string' && existing.length > 0) return existing;
  const seed = randomUUID();
  store.set('subscriptionIdentitySeed', seed);
  return seed;
}

function migrateLegacySubscriptionUrl(store: Store<AppStoreSchema>): void {
  const legacyUrl = store.get('subscriptionUrl');
  if (typeof legacyUrl === 'string' && legacyUrl.trim()) {
    const existing = store.get('subscriptions');
    if (!existing || existing.length === 0) {
      let migratedUrl = legacyUrl;
      if (
        migratedUrl === LEGACY_DEFAULT_SUBSCRIPTION_URL ||
        migratedUrl === MOBILE_LIST_TURBOPAGES_DEFAULT_URL
      ) {
        migratedUrl = DEFAULT_SUBSCRIPTION_URL;
      }
      store.set('subscriptions', [
        {
          id: randomUUID(),
          name: 'Default',
          url: migratedUrl,
          enabled: true,
        },
      ]);
      logger.info(
        'AppStore',
        'Migrated legacy subscriptionUrl to subscriptions list',
        { redactedUrl: redactUrl(migratedUrl) },
      );
    }
  } else if (
    !store.get('subscriptions') ||
    store.get('subscriptions').length === 0
  ) {
    store.set('subscriptions', [
      {
        id: randomUUID(),
        name: 'Default',
        url: DEFAULT_SUBSCRIPTION_URL,
        enabled: true,
      },
    ]);
  }

  store.delete('subscriptionUrl');
}
