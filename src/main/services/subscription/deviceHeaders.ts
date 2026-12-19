import { createHash } from 'crypto';
import { app } from 'electron';
import os from 'os';
import { getSubscriptionIdentitySeed } from '@/main/infrastructure/persistence/appStore';

const DEVICE_OS: Record<string, string> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
  android: 'Android',
};

let nativeMetadata: { osVersion?: string; deviceModel?: string } = {};

/** Android supplies optional, non-unique device metadata from its native bridge. */
export function setSubscriptionDeviceMetadata(
  metadata: typeof nativeMetadata,
): void {
  nativeMetadata = metadata;
}

function safeHeader(value: string | undefined): string | undefined {
  return (
    value
      ?.replace(/[^\x20-\x7e]/g, '')
      .trim()
      .slice(0, 100) || undefined
  );
}

export function subscriptionUserAgent(): string {
  return `UltimaVLESS/${safeHeader(app.getVersion?.()) ?? 'unknown'}`;
}

/** A stable, independently scoped pseudonym; never read serials or MAC addresses.
 * Using the origin prevents unrelated providers from correlating installations.
 * The private seed persists independently of the subscription (even failed adds).
 */
export function deriveSubscriptionHwid(seed: string, origin: string): string {
  return createHash('sha256')
    .update(`ultima-subscription-hwid-v1\0${seed}\0${origin}`)
    .digest('hex');
}

export async function subscriptionDeviceHeaders(
  url: URL,
): Promise<Record<string, string>> {
  const seed = await getSubscriptionIdentitySeed();
  const platform = os.platform();
  const version = safeHeader(nativeMetadata.osVersion ?? os.release?.());
  const model = safeHeader(nativeMetadata.deviceModel);
  return {
    'x-hwid': deriveSubscriptionHwid(seed, url.origin),
    'x-device-os': DEVICE_OS[platform] ?? platform,
    ...(version ? { 'x-ver-os': version } : {}),
    ...(model ? { 'x-device-model': model } : {}),
  };
}
