import * as Sentry from '@sentry/electron/main';
import { app } from 'electron';
import { logger } from './LoggerService';
import { sanitizeDiagnosticPayload } from '@/shared/sanitizeDiagnostics';

let sentryInitialized = false;
const DEFAULT_ENVIRONMENT =
  process.env.NODE_ENV || (app.isPackaged ? 'production' : 'development');

function getReleaseName(): string {
  return `ultima-vless-client@${app.getVersion()}`;
}

const PII_DENY_LIST = ['forwarded', '-ip', 'remote-', 'via', '-user'];

const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: {
    request: { deny: PII_DENY_LIST },
    response: { deny: PII_DENY_LIST },
  },
  httpBodies: [],
  urlQueryParams: { deny: PII_DENY_LIST },
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  graphQL: { document: false, variables: false },
};

export function initMainSentry(): boolean {
  if (sentryInitialized) {
    return true;
  }

  const dsn = process.env.SENTRY_DSN || process.env.VITE_SENTRY_DSN;
  if (!dsn) {
    logger.info('Sentry', 'Main Sentry init skipped: DSN is not configured');
    return false;
  }

  Sentry.init({
    dsn,
    enabled: true,
    environment: DEFAULT_ENVIRONMENT,
    release: getReleaseName(),
    // Protocol IPC requires registration before app 'ready'; fall back to
    // Classic IPC if an elevated relaunch waited past ready before init.
    ...(app.isReady() ? { ipcMode: Sentry.IPCMode.Classic } : {}),
    // Sentry Electron v8 collects IP addresses, cookies and HTTP bodies by
    // default; opt out so VPN users' network metadata is never sent.
    dataCollection: SENTRY_DATA_COLLECTION,
    initialScope: {
      tags: {
        process: 'main',
        platform: process.platform,
      },
    },
    beforeSend(event) {
      return sanitizeDiagnosticPayload(event);
    },
    beforeBreadcrumb(breadcrumb) {
      return sanitizeDiagnosticPayload(breadcrumb);
    },
  });

  sentryInitialized = true;
  logger.info('Sentry', 'Main Sentry initialized');
  return true;
}
