import React, { useState } from 'react';
import { ShieldCheck, ShieldAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  isSessionPhaseSelectable,
  type AppSessionSnapshot,
} from '@/shared/ipc';
import { Button } from './ui';

export function KillSwitchNotice({ session }: { session: AppSessionSnapshot }) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const canRelease = isSessionPhaseSelectable(session.phase);
  const uncertain = session.killSwitch === 'recovery';
  const warning = uncertain || canRelease;
  const Icon = warning ? ShieldAlert : ShieldCheck;

  async function release() {
    setPending(true);
    setFailed(false);
    try {
      const result = await window.electronAPI.disconnect();
      setFailed(!result.ok);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  }

  return (
    <div
      role={warning ? 'alert' : 'status'}
      className={
        'flex shrink-0 items-center gap-2.5 border-b px-4 py-1.5 text-xs leading-4 text-fg ' +
        (warning
          ? 'border-warn-line bg-warn-soft'
          : 'border-ok-line bg-ok-soft')
      }
    >
      <Icon aria-hidden className="h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1">
        {failed && canRelease
          ? t('settings.network.killSwitchError')
          : uncertain
            ? t('settings.network.killSwitchRecovery')
            : canRelease
              ? t('settings.network.killSwitchBlocked')
              : t('settings.network.killSwitchActive')}
      </span>
      {canRelease && (
        <Button
          variant="ghost"
          size="sm"
          disabled={pending}
          onClick={() => void release()}
        >
          {t('settings.network.killSwitchRelease')}
        </Button>
      )}
    </div>
  );
}
