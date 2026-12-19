import { describe, expect, it } from 'vitest';
import {
  parseDeviceTestProfile,
  serializeDeviceTestProfile,
  type DeviceTestProfile,
} from '@/shared/deviceTestProfile';

const profile: DeviceTestProfile = {
  kind: 'ultima-device-test-profile',
  schemaVersion: 1,
  hwid: 'test-12345678-9abc-4def-8012-3456789abcde',
  os: 'Android',
  osVersion: '17',
  deviceModel: 'Example Phone',
  userAgent: 'UltimaVLESS/test',
};

describe('offline device test profiles', () => {
  it('preserves each diagnostic field across a full round trip', () => {
    expect(parseDeviceTestProfile(serializeDeviceTestProfile(profile))).toEqual(
      profile,
    );
    const withoutMetadata = { ...profile, osVersion: null, deviceModel: null };
    expect(
      parseDeviceTestProfile(serializeDeviceTestProfile(withoutMetadata)),
    ).toEqual(withoutMetadata);
  });
  it.each([
    { schemaVersion: 2 },
    { kind: 'subscription' },
    { hwid: 'a'.repeat(64) },
    { hwid: 'test-invalid\n' },
    { os: 'Android\r\nInjected: true' },
    { os: '' },
    { osVersion: 17 },
    { deviceModel: 'x'.repeat(200) },
    { userAgent: null },
    { subscriptionIdentitySeed: 'private' },
    { url: 'https://provider.example/sub' },
  ])('rejects invalid or live identity fields: %j', (patch) => {
    expect(() =>
      parseDeviceTestProfile(JSON.stringify({ ...profile, ...patch })),
    ).toThrow();
  });
  it.each(['null', '[]', '{}', '{oops', ' '.repeat(8193)])(
    'rejects invalid or oversized JSON',
    (json) => {
      expect(() => parseDeviceTestProfile(json)).toThrow();
    },
  );
});
