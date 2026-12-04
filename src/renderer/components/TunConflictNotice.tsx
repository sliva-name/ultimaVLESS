import React, { useState } from 'react';
import { AlertTriangle, Check, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TunConflictCheck } from '@/shared/ipc';
import type { ConnectionMode } from '@/shared/types';
import { Button, IconButton } from '@/renderer/components/ui';
import {
  readDismissedConflicts,
  rememberDismissedConflicts,
} from '@/renderer/utils/tunConflictDismissals';

interface TunConflictNoticeProps {
  check: TunConflictCheck | null;
  connectionMode: ConnectionMode;
  /** The diagnostics page, which lists the apps and closes them. */
  onOpenDetails: () => void;
}

const LINE =
  'shrink-0 w-full max-w-[560px] mx-auto flex items-center gap-2.5 rounded-xl border pl-3.5 pr-1.5 py-1.5 page-in';

/**
 * One line above the stage when the check main runs on every TUN connect
 * attempt finds something in TUN's way right now: another VPN's tunnel on
 * the default route, a proxy client, a DPI tool or a stray core. An
 * installed VPN that is switched off is not named here; the diagnostics
 * page lists it. Hiding is remembered until another app turns up.
 */
export const TunConflictNotice: React.FC<TunConflictNoticeProps> = ({
  check,
  connectionMode,
  onOpenDetails,
}) => {
  const { t } = useTranslation();
  const [dismissed, setDismissed] = useState(readDismissedConflicts);
  const [resolvedHiddenId, setResolvedHiddenId] = useState<number | null>(null);

  if (!check || connectionMode !== 'tun' || !check.scan?.supported) {
    return null;
  }
  const active = check.scan.apps.filter((app) => app.active);

  if (active.length > 0) {
    if (active.every((app) => dismissed.has(app.id))) return null;
    const names = active.map((app) => app.name).join(', ');
    return (
      <div role="alert" className={`${LINE} border-warn-line bg-warn-soft`}>
        <AlertTriangle
          aria-hidden
          strokeWidth={2}
          className="w-4 h-4 shrink-0 text-warn"
        />
        <span
          className="flex-1 min-w-0 line-clamp-2 text-[13px] leading-5 text-fg"
          title={names}
        >
          {t('conflicts.banner', { apps: names })}
        </span>
        <Button size="sm" variant="ghost" onClick={onOpenDetails}>
          {t('conflicts.details')}
        </Button>
        <IconButton
          icon={X}
          size={24}
          label={t('conflicts.dismiss')}
          onClick={() =>
            setDismissed((previous) =>
              rememberDismissedConflicts(
                previous,
                active.map((app) => app.id),
              ),
            )
          }
        />
      </div>
    );
  }

  if (check.resolved && resolvedHiddenId !== check.id) {
    return (
      <div role="status" className={`${LINE} border-ok-line bg-ok-soft`}>
        <Check aria-hidden className="w-4 h-4 shrink-0 text-ok" />
        <span className="flex-1 min-w-0 text-[13px] leading-5 text-fg">
          {t('conflicts.resolved')}
        </span>
        <IconButton
          icon={X}
          size={24}
          label={t('conflicts.dismiss')}
          onClick={() => setResolvedHiddenId(check.id)}
        />
      </div>
    );
  }

  return null;
};
