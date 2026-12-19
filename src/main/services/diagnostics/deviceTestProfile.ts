import { randomUUID } from 'crypto';
import type { DeviceTestProfile } from '@/shared/deviceTestProfile';
import {
  subscriptionDeviceMetadata,
  subscriptionUserAgent,
} from '@/main/services/subscription/deviceHeaders';

/** Generate a synthetic sample. The live subscription identity is not read. */
export function createDeviceTestProfile(): DeviceTestProfile {
  return {
    kind: 'ultima-device-test-profile',
    schemaVersion: 1,
    hwid: `test-${randomUUID()}`,
    ...subscriptionDeviceMetadata(),
    userAgent: subscriptionUserAgent(),
  };
}
