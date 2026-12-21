import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { UltimaCore, type VpnProtection } from '../../native/UltimaCore';
import { ErrorText, Foot, NavChevron, Panel, Row, RowGroup } from './kit';

export function KillSwitchPanel({ connected }: { connected: boolean }) {
  const { t } = useTranslation();
  const [policy, setPolicy] = useState<VpnProtection>({});
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let generation = 0;
    async function readPolicy() {
      const current = ++generation;
      const result = await (connected && !document.hidden
        ? UltimaCore.getVpnProtection().catch(() => ({}))
        : {});
      if (current === generation) setPolicy(result);
    }
    function refresh() {
      // Keep the last reading displayed while a visible, connected VPN
      // refreshes. An unavailable response still clears stale state.
      if (!connected || document.hidden) setPolicy({});
      void readPolicy();
    }
    void readPolicy();
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('ultimaVpnResume', refresh);
    return () => {
      generation++;
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('ultimaVpnResume', refresh);
    };
  }, [connected]);

  async function openSettings() {
    setFailed(false);
    try {
      await UltimaCore.openVpnSettings();
    } catch {
      setFailed(true);
    }
  }

  const value = (enabled?: boolean) =>
    !connected || typeof enabled !== 'boolean'
      ? t('mobile.killSwitch.unknown')
      : enabled
        ? t('mobile.killSwitch.on')
        : t('mobile.killSwitch.off');

  return (
    <Panel
      title={t('settings.network.tunKillSwitch')}
      desc={t('mobile.killSwitch.guide')}
      foot={
        <>
          {(!connected || typeof policy.lockdown !== 'boolean') && (
            <Foot>{t('mobile.killSwitch.requirements')}</Foot>
          )}
          <Foot tone="warn">{t('mobile.killSwitch.exclusions')}</Foot>
          {failed && <ErrorText>{t('mobile.killSwitch.error')}</ErrorText>}
        </>
      }
    >
      <RowGroup>
        <Row
          label={t('mobile.killSwitch.alwaysOn')}
          wrap
          trailing={value(policy.alwaysOn)}
        />
        <Row
          label={t('mobile.killSwitch.lockdown')}
          wrap
          trailing={value(policy.lockdown)}
        />
        <Row
          label={t('mobile.killSwitch.open')}
          wrap
          trailing={<NavChevron />}
          onClick={() => void openSettings()}
        />
      </RowGroup>
    </Panel>
  );
}
