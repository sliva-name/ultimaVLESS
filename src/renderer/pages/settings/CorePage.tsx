import React from 'react';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_PERFORMANCE_SETTINGS,
  SOCKET_MARK_MAX,
  TUN_MTU_MAX,
  TUN_MTU_MIN,
  VALID_TLS_FRAGMENT_MODES,
  type DomainStrategy,
  type LogLevel,
  type PerformanceSettings,
  type TlsFingerprint,
  type XudpProxyUDP443,
} from '@/shared/types';
import type { NetworkSettings } from '@/renderer/hooks/useNetworkSettings';
import {
  CORE_FIELDS,
  FINGERPRINT_LABELS,
  TLS_FRAGMENT_LABEL_KEYS,
} from '@/renderer/settingsModel';
import {
  Button,
  MbpsField,
  NumberField,
  Panel,
  Row,
  RowGroup,
  Select,
  TextField,
  Toggle,
  type SelectOption,
} from '@/renderer/components/ui';
import { DraftPage, useSettingsLock } from './DraftPage';

type Field = keyof PerformanceSettings;

/** What an interface is called on each system. */
const BIND_INTERFACE_PLACEHOLDERS: Record<string, string> = {
  win32: 'Ethernet',
  darwin: 'en0',
  linux: 'eth0',
};

/** «Ядро Xray»: low-level Xray parameters, grouped as in the design. */
export const CorePage: React.FC<{ net: NetworkSettings }> = ({ net }) => {
  const { t } = useTranslation();
  const locked = useSettingsLock();
  const { perfSettings, updatePerfField } = net;
  const platform = net.tunCapability?.platform ?? '';

  const toggle = (field: Field & keyof PerformanceSettings, key: string) => (
    <Row
      label={t(`settings.network.${key}`)}
      hint={t(`settings.network.${key}Hint`)}
      trailing={
        <Toggle
          checked={perfSettings[field] as boolean}
          onChange={(v) =>
            updatePerfField(field, v as PerformanceSettings[typeof field])
          }
          ariaLabel={t(`settings.network.${key}`)}
        />
      }
    />
  );

  const number = (field: Field, key: string, min: number, max: number) => (
    <Row
      label={t(`settings.network.${key}`)}
      hint={t(`settings.network.${key}Hint`)}
      trailing={
        <NumberField
          label={t(`settings.network.${key}`)}
          value={perfSettings[field] as number}
          min={min}
          max={max}
          onChange={(v) =>
            updatePerfField(field, v as PerformanceSettings[typeof field])
          }
        />
      }
    />
  );

  const select = (field: Field, key: string, options: SelectOption[]) => (
    <Row
      label={t(`settings.network.${key}`)}
      hint={t(`settings.network.${key}Hint`)}
      trailing={
        <Select
          value={perfSettings[field] as string}
          onChange={(v) =>
            updatePerfField(field, v as PerformanceSettings[typeof field])
          }
          options={options}
          ariaLabel={t(`settings.network.${key}`)}
        />
      }
    />
  );

  const mbps = (field: 'hysteriaUpMbps' | 'hysteriaDownMbps') => (
    <Row
      label={t(`settings.network.${field}`)}
      hint={t(`settings.network.${field}Hint`)}
      trailing={
        <MbpsField
          label={t(`settings.network.${field}`)}
          value={perfSettings[field]}
          onChange={(v) => updatePerfField(field, v)}
        />
      }
    />
  );

  // Puts this page's fields back as unsaved edits; routing and DNS stay.
  const resetCore = () => {
    for (const field of CORE_FIELDS) {
      updatePerfField(field, DEFAULT_PERFORMANCE_SETTINGS[field]);
    }
  };

  return (
    <DraftPage
      net={net}
      title={t('pages.core.title')}
      lead={t('settings.network.advancedHint')}
      lockText={t('settings.network.performanceLocked')}
      actions={
        <Button variant="danger" onClick={resetCore} disabled={locked}>
          {t('settings.network.resetDefaults')}
        </Button>
      }
    >
      <Panel
        title={t('pages.core.mux')}
        note={t('pages.nextConnection')}
        locked={locked}
      >
        <RowGroup>
          {toggle('muxEnabled', 'muxEnabled')}
          {perfSettings.muxEnabled &&
            number('muxConcurrency', 'muxConcurrency', 1, 1024)}
          {number('xhttpMaxConnections', 'xhttpMaxConnections', 1, 16)}
        </RowGroup>
      </Panel>

      <Panel title={t('pages.core.udp')} locked={locked}>
        <RowGroup>
          {number('xudpConcurrency', 'xudpConcurrency', 1, 1024)}
          {select('xudpProxyUDP443', 'xudpProxyUDP443', [
            {
              value: 'reject' satisfies XudpProxyUDP443,
              label: t('settings.network.udp443Reject'),
              description: 'QUIC → TCP',
            },
            {
              value: 'allow' satisfies XudpProxyUDP443,
              label: t('settings.network.udp443Allow'),
              description: 'XUDP mux',
            },
            {
              value: 'skip' satisfies XudpProxyUDP443,
              label: t('settings.network.udp443Skip'),
              description: 'Native UDP',
            },
          ])}
        </RowGroup>
      </Panel>

      <Panel
        title="Hysteria2"
        desc={t('settings.network.hysteriaBandwidthHint')}
        locked={locked}
      >
        <RowGroup>
          {mbps('hysteriaUpMbps')}
          {mbps('hysteriaDownMbps')}
        </RowGroup>
      </Panel>

      <Panel
        title={t('pages.core.antiDpi')}
        note={t('pages.nextConnection')}
        locked={locked}
      >
        <RowGroup>
          {select(
            'tlsFragment',
            'tlsFragment',
            VALID_TLS_FRAGMENT_MODES.map((value) => ({
              value,
              label: t(TLS_FRAGMENT_LABEL_KEYS[value]),
              description:
                value === 'off'
                  ? undefined
                  : t(`${TLS_FRAGMENT_LABEL_KEYS[value]}Desc`),
            })),
          )}
          {toggle('udpNoise', 'udpNoise')}
        </RowGroup>
      </Panel>

      <Panel title={t('pages.core.transport')} locked={locked}>
        <RowGroup>
          {number('tunMtu', 'tunMtu', TUN_MTU_MIN, TUN_MTU_MAX)}
          {toggle('tcpFastOpen', 'tcpFastOpen')}
          {toggle('sniffingRouteOnly', 'sniffingRouteOnly')}
          {select(
            'domainStrategy',
            'domainStrategy',
            (['AsIs', 'IPIfNonMatch', 'IPOnDemand'] as DomainStrategy[]).map(
              (value) => ({ value, label: value }),
            ),
          )}
          <Row
            label={t('settings.network.bindInterface')}
            hint={t('settings.network.bindInterfaceHint')}
            trailing={
              <TextField
                mono
                className="w-40"
                value={perfSettings.bindInterface}
                placeholder={BIND_INTERFACE_PLACEHOLDERS[platform] ?? 'eth0'}
                aria-label={t('settings.network.bindInterface')}
                onChange={(e) =>
                  updatePerfField('bindInterface', e.target.value)
                }
              />
            }
          />
          {platform === 'linux' && toggle('tcpMptcp', 'tcpMptcp')}
          {platform === 'linux' &&
            number('socketMark', 'socketMark', 0, SOCKET_MARK_MAX)}
        </RowGroup>
      </Panel>

      <Panel title={t('pages.core.fingerprintLogs')} locked={locked}>
        <RowGroup>
          {select(
            'fingerprint',
            'fingerprint',
            (Object.keys(FINGERPRINT_LABELS) as TlsFingerprint[]).map(
              (value) => ({ value, label: FINGERPRINT_LABELS[value] }),
            ),
          )}
          {select(
            'logLevel',
            'logLevel',
            (['debug', 'info', 'warning', 'error', 'none'] as LogLevel[]).map(
              (value) => ({ value, label: value }),
            ),
          )}
        </RowGroup>
      </Panel>
    </DraftPage>
  );
};
