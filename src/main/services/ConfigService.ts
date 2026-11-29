import Store from 'electron-store';
import {
  isUnmodifiedLegacyPerformanceSettings,
  normalizePerformanceSettings,
} from '@/shared/performanceSettings';
import {
  ConnectionMode,
  DEFAULT_PERFORMANCE_SETTINGS,
  PerformanceSettings,
} from '@/shared/types';
import {
  getAppStore,
  type AppStoreSchema,
} from '@/main/infrastructure/persistence/appStore';
import { logger } from './LoggerService';
import {
  DEFAULT_LANGUAGE,
  isSupportedLanguage,
  type UiLanguage,
} from '@/shared/constants';

/**
 * Persistent session/settings store. Server catalog and subscriptions live in
 * ServerRepository / SubscriptionRepository on the same electron-store file.
 */
export class ConfigService {
  private store: Store<AppStoreSchema>;

  constructor() {
    this.store = getAppStore();
    this.migrateLegacyPerformanceDefaults();
    this.migrateToRealDelayDefault();
    logger.info('ConfigService', 'Initialized', { path: this.store.path });
  }

  /**
   * Real delay replaced TCP as the default ping method. The store holds the
   * old default verbatim (written on first launch), so a stored `tcp` almost
   * never was a choice: move it once. A later switch back to TCP stays.
   */
  private migrateToRealDelayDefault(): void {
    if (this.store.get('realDelayDefaultApplied')) {
      return;
    }
    const stored = this.store.get('performanceSettings');
    if (stored && stored.pingMethod === 'tcp') {
      this.store.set('performanceSettings', {
        ...stored,
        pingMethod: 'real',
      });
      logger.info('ConfigService', 'Moved the ping method to real delay');
    }
    this.store.set('realDelayDefaultApplied', true);
  }

  /**
   * Older builds defaulted to a feature-heavy Xray config (TCP mux, ad/BT
   * routing, IPIfNonMatch). Move users who never changed those settings to the
   * lean current defaults while preserving explicitly customized values.
   */
  private migrateLegacyPerformanceDefaults(): void {
    const stored = this.store.get('performanceSettings');
    if (!stored || !isUnmodifiedLegacyPerformanceSettings(stored)) {
      return;
    }
    this.store.set('performanceSettings', DEFAULT_PERFORMANCE_SETTINGS);
    logger.info(
      'ConfigService',
      'Migrated legacy performance defaults to lean Xray defaults',
    );
  }

  public getSelectedServerId(): string | null {
    return this.store.get('selectedServerId');
  }

  public setSelectedServerId(id: string | null): void {
    this.store.set('selectedServerId', id);
  }

  /** Proxy chains: server id → the server it is reached through. */
  public getServerChains(): Record<string, string> {
    const chains = this.store.get('serverChains');
    return chains && typeof chains === 'object' ? { ...chains } : {};
  }

  /** Sets (or with null, removes) the server `serverId` goes through. */
  public setServerVia(serverId: string, viaId: string | null): void {
    const chains = this.getServerChains();
    if (viaId) chains[serverId] = viaId;
    else delete chains[serverId];
    this.store.set('serverChains', chains);
  }

  public getConnectionMode(): ConnectionMode {
    return this.store.get('connectionMode') || 'proxy';
  }

  public setConnectionMode(mode: ConnectionMode): void {
    this.store.set('connectionMode', mode);
  }

  public setPendingTunReconnect(serverId: string): void {
    this.store.set('pendingTunReconnect', {
      serverId,
      createdAt: Date.now(),
    });
  }

  public peekPendingTunReconnect(
    maxAgeMs: number = 2 * 60 * 1000,
  ): string | null {
    return this.readPendingTunReconnect(
      this.store.get('pendingTunReconnect'),
      maxAgeMs,
    );
  }

  public consumePendingTunReconnect(
    maxAgeMs: number = 2 * 60 * 1000,
  ): string | null {
    const pending = this.store.get('pendingTunReconnect');
    this.store.set('pendingTunReconnect', null);
    return this.readPendingTunReconnect(pending, maxAgeMs);
  }

  private readPendingTunReconnect(
    pending: AppStoreSchema['pendingTunReconnect'],
    maxAgeMs: number,
  ): string | null {
    if (
      !pending ||
      typeof pending.serverId !== 'string' ||
      typeof pending.createdAt !== 'number'
    ) {
      return null;
    }

    const ageMs = Date.now() - pending.createdAt;
    if (ageMs < 0 || ageMs > maxAgeMs) {
      logger.info('ConfigService', 'Dropped stale pending TUN reconnect', {
        ageMs,
        maxAgeMs,
      });
      return null;
    }

    return pending.serverId;
  }

  public clearPendingTunReconnect(): void {
    this.store.set('pendingTunReconnect', null);
  }

  public getPerformanceSettings(): PerformanceSettings {
    return normalizePerformanceSettings(this.store.get('performanceSettings'));
  }

  public setPerformanceSettings(settings: PerformanceSettings): void {
    const normalized = normalizePerformanceSettings(settings);
    this.store.set('performanceSettings', normalized);
    logger.info('ConfigService', 'setPerformanceSettings', {
      ...normalized,
      bypassDomains: normalized.bypassDomains.length,
      bypassIps: normalized.bypassIps.length,
      proxyDomains: normalized.proxyDomains.length,
      proxyIps: normalized.proxyIps.length,
      proxyApps: normalized.proxyApps.length,
      directApps: normalized.directApps.length,
    });
  }

  public getUiLanguage(): UiLanguage {
    const stored = this.store.get('uiLanguage');
    return isSupportedLanguage(stored) ? stored : DEFAULT_LANGUAGE;
  }

  public setUiLanguage(language: UiLanguage): void {
    this.store.set('uiLanguage', language);
    logger.info('ConfigService', 'setUiLanguage', { language });
  }

  /** On unless the user turned it off; configs from older builds have no key. */
  public getAutoSwitchingEnabled(): boolean {
    return this.store.get('autoSwitchingEnabled') !== false;
  }

  public setAutoSwitchingEnabled(enabled: boolean): void {
    this.store.set('autoSwitchingEnabled', enabled);
    logger.info('ConfigService', 'setAutoSwitchingEnabled', { enabled });
  }
}

export const configService = new ConfigService();
