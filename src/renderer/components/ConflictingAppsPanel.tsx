import React from 'react';
import clsx from 'clsx';
import { AlertTriangle, Check, Loader2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { localizeError } from '@/shared/localizeError';
import type { ConflictingAppView, ConflictingAppsScan } from '@/shared/ipc';

interface ConflictingAppsPanelProps {
  scan: ConflictingAppsScan | null;
  scanning: boolean;
  error: string | null;
  closingIds: ReadonlySet<string>;
  failedIds: ReadonlySet<string>;
  onCloseApp: (appId: string) => void;
  onRescan: () => void;
  className?: string;
}

function uniqueImages(app: ConflictingAppView): string {
  return [
    ...new Set([...app.processes, ...app.services].map((proc) => proc.image)),
  ].join(', ');
}

/**
 * Other VPN/proxy software on the diagnostics page: first what is in TUN's
 * way right now (with a per-app "Close"), then what is installed or running
 * but idle — a VPN with its tunnel off does not touch TUN.
 */
export const ConflictingAppsPanel: React.FC<ConflictingAppsPanelProps> = ({
  scan,
  scanning,
  error,
  closingIds,
  failedIds,
  onCloseApp,
  onRescan,
  className,
}) => {
  const { t, i18n } = useTranslation();
  const apps = scan?.apps ?? [];
  const scanFailed = error && (
    <p className="m-0 text-xs leading-4 text-warn">
      {t('conflicts.scanFailed', {
        error: localizeError(error, i18n.language),
      })}
    </p>
  );

  if (scan && !scan.supported) return null;

  if (apps.length === 0) {
    if (error) {
      return <div className={className}>{scanFailed}</div>;
    }
    if (!scan) {
      return scanning ? (
        <div
          className={clsx(
            'flex items-center gap-2 text-xs leading-4 text-fg2',
            className,
          )}
        >
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          {t('conflicts.scanning')}
        </div>
      ) : null;
    }
    return (
      <div
        role="status"
        className={clsx(
          'flex items-center gap-2.5 rounded-lg border border-ok-line bg-ok-soft px-3 py-2 text-xs leading-4 text-fg',
          className,
        )}
      >
        <Check className="w-4 h-4 shrink-0 text-ok" />
        <span className="flex-1 min-w-0">{t('conflicts.none')}</span>
        <RescanButton
          label={t('conflicts.rescan')}
          scanning={scanning}
          onClick={onRescan}
        />
      </div>
    );
  }

  const active = apps.filter((app) => app.active);
  const ordered = [...active, ...apps.filter((app) => !app.active)];

  return (
    <div
      role={active.length > 0 ? 'alert' : 'status'}
      className={clsx(
        'rounded-xl border p-4 flex flex-col gap-3 text-left',
        active.length > 0
          ? 'border-warn-line bg-warn-soft'
          : 'border-line bg-s1',
        className,
      )}
    >
      {active.length > 0 ? (
        <div className="flex items-start gap-3">
          <AlertTriangle
            strokeWidth={2}
            className="w-4 h-4 text-warn shrink-0 mt-0.5"
          />
          <div className="flex-1 min-w-0">
            <div className="text-sm leading-5 font-semibold text-fg">
              {t('conflicts.title')}
            </div>
            <div className="mt-1 text-[13px] leading-5 text-fg2">
              {t('conflicts.hint')}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2.5 text-[13px] leading-5 text-fg">
          <Check className="w-4 h-4 shrink-0 text-ok" />
          {t('conflicts.noneActive')}
        </div>
      )}

      <ul className="m-0 p-0 list-none flex flex-col gap-1.5">
        {ordered.map((app) => (
          <AppRow
            key={app.id}
            app={app}
            closing={closingIds.has(app.id)}
            failed={failedIds.has(app.id)}
            onClose={() => onCloseApp(app.id)}
          />
        ))}
      </ul>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="m-0 text-xs leading-4 text-fg2">
          {active.length > 0 ? t('conflicts.reconnectHint') : null}
        </p>
        <RescanButton
          label={t('conflicts.rescan')}
          scanning={scanning}
          onClick={onRescan}
        />
      </div>
      {scanFailed}
    </div>
  );
};

const AppRow: React.FC<{
  app: ConflictingAppView;
  closing: boolean;
  failed: boolean;
  onClose: () => void;
}> = ({ app, closing, failed, onClose }) => {
  const { t } = useTranslation();
  const images = uniqueImages(app);
  // A VPN's tunnel belongs to its service: killing the window leaves it up.
  const closable =
    app.active &&
    app.processes.length > 0 &&
    !(app.category === 'vpn' && app.tunnels.length > 0);

  let status: string | null = null;
  if (app.tunnels.length > 0) {
    status = t('conflicts.status.tunnel', {
      adapter: app.tunnels.map((tunnel) => tunnel.name).join(', '),
    });
  } else if (!app.active) {
    status =
      app.category === 'vpn'
        ? t('conflicts.status.vpnOff')
        : t('conflicts.status.serviceOnly');
  } else if (app.services.length > 0) {
    status = t('conflicts.serviceKeepsRunning');
  }

  return (
    <li
      className={clsx(
        'flex items-center justify-between gap-3 rounded-lg border border-line bg-s1 px-3 py-2',
        !app.active && 'opacity-75',
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] leading-5 font-medium text-fg">
            {app.name}
          </span>
          <span className="h-5 box-border inline-flex items-center rounded border border-line bg-s2 px-1.5 text-[11px] leading-4 font-medium text-fg3">
            {t(`conflicts.category.${app.category}`)}
          </span>
        </div>
        {images && (
          <div
            className="truncate font-mono text-[11px] leading-4 text-fg3"
            title={images}
          >
            {images}
          </div>
        )}
        {status && (
          <div
            className={clsx(
              'mt-1 text-xs leading-4',
              app.active ? 'text-fg2' : 'text-fg3',
            )}
          >
            {status}
          </div>
        )}
        {failed && (
          <div className="mt-1 text-xs leading-4 text-warn">
            {t('conflicts.closeFailed')}
          </div>
        )}
      </div>
      {closable && (
        <button
          type="button"
          onClick={onClose}
          disabled={closing}
          className="flex shrink-0 items-center gap-1.5 h-7 rounded-md bg-acc-fill px-2.5 text-xs leading-4 font-normal text-white hover:brightness-110 disabled:cursor-wait disabled:opacity-60"
        >
          {closing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          {closing ? t('conflicts.closing') : t('conflicts.close')}
        </button>
      )}
    </li>
  );
};

const RescanButton: React.FC<{
  label: string;
  scanning: boolean;
  onClick: () => void;
}> = ({ label, scanning, onClick }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={scanning}
    className="flex shrink-0 items-center gap-1.5 h-7 rounded-md border border-line2 bg-s1 px-2.5 text-xs leading-4 font-normal text-fg transition-colors hover:bg-s2 disabled:opacity-50"
  >
    <RefreshCw className={clsx('w-3.5 h-3.5', scanning && 'animate-spin')} />
    {label}
  </button>
);
