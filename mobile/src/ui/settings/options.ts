import type { TFunction } from 'i18next';
import {
  VALID_TLS_FRAGMENT_MODES,
  type PerformanceSettings,
} from '@/shared/types';
import {
  FINGERPRINT_LABELS,
  TLS_FRAGMENT_LABEL_KEYS,
} from '@/renderer/settingsModel';
import type { SelectOption } from './kit';

export { countChanges, FINGERPRINT_LABELS } from '@/renderer/settingsModel';

export const FINGERPRINT_OPTIONS: SelectOption[] = Object.entries(
  FINGERPRINT_LABELS,
).map(([value, label]) => ({ value, label }));

export const DOMAIN_STRATEGY_OPTIONS: SelectOption[] = [
  'AsIs',
  'IPIfNonMatch',
  'IPOnDemand',
].map((value) => ({ value, label: value }));

export const LOG_LEVEL_OPTIONS: SelectOption[] = [
  'debug',
  'info',
  'warning',
  'error',
  'none',
].map((value) => ({ value, label: value }));

export function tlsFragmentOptions(t: TFunction): SelectOption[] {
  return VALID_TLS_FRAGMENT_MODES.map((value) => ({
    value,
    label: t(TLS_FRAGMENT_LABEL_KEYS[value]),
  }));
}

export function udp443Options(t: TFunction): SelectOption[] {
  return [
    { value: 'reject', label: t('settings.network.udp443Reject') },
    { value: 'allow', label: t('settings.network.udp443Allow') },
    { value: 'skip', label: t('settings.network.udp443Skip') },
  ];
}

/** Fields the "Xray core" screen shows and resets. */
export const CORE_FIELDS = [
  'muxEnabled',
  'muxConcurrency',
  'xhttpMaxConnections',
  'xudpConcurrency',
  'xudpProxyUDP443',
  'hysteriaUpMbps',
  'hysteriaDownMbps',
  'sniffingRouteOnly',
  'domainStrategy',
  'fingerprint',
  'logLevel',
  'tlsFragment',
  'udpNoise',
] as const satisfies readonly (keyof PerformanceSettings)[];
