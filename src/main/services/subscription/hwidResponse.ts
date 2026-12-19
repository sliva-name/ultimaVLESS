import type { VlessConfig } from '@/shared/types';

export const HWID_REQUIRED_ERROR =
  'This subscription requires HWID. Enable the device identifier when adding or editing it.';
export const HWID_REJECTED_ERROR =
  'The provider did not accept the device identifier. Contact the subscription provider.';
export const HWID_LIMIT_ERROR =
  'The subscription device limit has been reached. Remove an unused device or contact the provider.';
export const HWID_PROXY_ERROR =
  'HWID is available only for direct subscriptions. Disable Yandex Translate and use the original subscription URL.';
export const PLACEHOLDER_SERVERS_ERROR =
  'The subscription returned only placeholder servers. Contact the subscription provider.';

function isTrue(headers: Headers | undefined, name: string): boolean {
  const value = headers?.get?.(name)?.trim().toLowerCase();
  return value === 'true' || value === '1';
}

/** Some panels send HTTP 200 and a VLESS-shaped error message instead of real servers.
 * Not-supported takes precedence over the legacy limit indicator when both are set.
 */
export function checkHwidResponse(
  headers: Headers,
  sendHwid: boolean,
  viaProxy: boolean,
): void {
  if (isTrue(headers, 'x-hwid-not-supported')) {
    throw new Error(
      viaProxy
        ? HWID_PROXY_ERROR
        : sendHwid
          ? HWID_REJECTED_ERROR
          : HWID_REQUIRED_ERROR,
    );
  }
  if (
    isTrue(headers, 'x-hwid-max-devices-reached') ||
    isTrue(headers, 'x-hwid-limit')
  ) {
    throw new Error(HWID_LIMIT_ERROR);
  }
}

/** An unspecified endpoint on port 1 is a common subscription notice, not a server. */
export function isPlaceholderSubscriptionServer(config: VlessConfig): boolean {
  return (
    config.port === 1 &&
    (config.address === '0.0.0.0' || config.address === '::')
  );
}
