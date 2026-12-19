/** A standalone diagnostic fixture, never an identity used by subscription HTTP requests. */
export interface DeviceTestProfile {
  kind: 'ultima-device-test-profile';
  schemaVersion: 1;
  hwid: string;
  os: string;
  osVersion: string | null;
  deviceModel: string | null;
  userAgent: string;
}

export const MAX_DEVICE_TEST_PROFILE_BYTES = 8192;

const PROFILE_KEYS = [
  'kind',
  'schemaVersion',
  'hwid',
  'os',
  'osVersion',
  'deviceModel',
  'userAgent',
];

function printable(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 160 &&
    !/[^ -\x7e]/.test(value)
  );
}

function optionalPrintable(value: unknown): value is string | null {
  return value === null || printable(value);
}

export function parseDeviceTestProfile(json: string): DeviceTestProfile {
  if (
    json.length > MAX_DEVICE_TEST_PROFILE_BYTES ||
    new TextEncoder().encode(json).length > MAX_DEVICE_TEST_PROFILE_BYTES
  ) {
    throw new Error('Device test profile too large');
  }
  const value: unknown = JSON.parse(json);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid device test profile');
  }
  const data = value as Record<string, unknown>;
  if (
    Object.keys(data).length !== PROFILE_KEYS.length ||
    !PROFILE_KEYS.every((key) => Object.hasOwn(data, key)) ||
    data.kind !== 'ultima-device-test-profile' ||
    data.schemaVersion !== 1 ||
    !printable(data.hwid) ||
    !/^test-[a-zA-Z0-9._:-]{5,59}$/.test(data.hwid) ||
    !printable(data.os) ||
    !optionalPrintable(data.osVersion) ||
    !optionalPrintable(data.deviceModel) ||
    !printable(data.userAgent)
  ) {
    throw new Error('Invalid device test profile');
  }
  return {
    kind: data.kind,
    schemaVersion: data.schemaVersion,
    hwid: data.hwid,
    os: data.os,
    osVersion: data.osVersion,
    deviceModel: data.deviceModel,
    userAgent: data.userAgent,
  };
}

export function serializeDeviceTestProfile(profile: DeviceTestProfile): string {
  return JSON.stringify(profile, null, 2);
}
