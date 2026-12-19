import dns from 'dns';
import { encode } from 'js-base64';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubscriptionService } from '@/main/services/SubscriptionService';
import { createDeviceTestProfile } from '@/main/services/diagnostics/deviceTestProfile';
import {
  parseDeviceTestProfile,
  serializeDeviceTestProfile,
} from '@/shared/deviceTestProfile';
import { deriveSubscriptionHwid } from '@/main/services/subscription/deviceHeaders';
import {
  HWID_LIMIT_ERROR,
  HWID_PROXY_ERROR,
  HWID_REJECTED_ERROR,
  HWID_REQUIRED_ERROR,
  PLACEHOLDER_SERVERS_ERROR,
} from '@/main/services/subscription/hwidResponse';
import {
  normalizeAddSubscriptionPayload,
  normalizeUpdateSubscriptionPayload,
} from '@/main/ipc/validators';
import { localizeError } from '@/shared/localizeError';

const seed = vi.hoisted(() => ({
  get: vi.fn(async () => 'private-test-seed'),
}));
vi.mock('@/main/infrastructure/persistence/appStore', () => ({
  getSubscriptionIdentitySeed: seed.get,
}));

const URL = 'https://provider.example/sub';
const VALID =
  'vless://11111111-2222-3333-4444-555555555555@a.example.com:443?type=tcp&security=tls#Real';
const NOTICE =
  'vless://11111111-2222-3333-4444-555555555555@0.0.0.0:1?type=tcp&security=none#Notice';
const BASE64_NOTICE = encode(
  [NOTICE, NOTICE.replace('#Notice', '#Contact')].join('\n'),
);

function response(
  headers: Record<string, string> = {},
  body = encode(VALID),
  status = 200,
) {
  return new Response(body, { status, headers });
}

function redirect(location: string) {
  return new Response(null, { status: 302, headers: { location } });
}

describe('subscription device identification', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const service = new SubscriptionService();
  const headersAt = (index = 0) =>
    new Headers(fetchMock.mock.calls[index]?.[1]?.headers);

  beforeEach(() => {
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
    ] as never);
    vi.stubGlobal('fetch', fetchMock);
    seed.get.mockClear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it('uses the UltimaVLESS user agent without generating or sharing HWID by default', async () => {
    fetchMock.mockResolvedValueOnce(response());
    expect(await service.fetchAndParse(URL)).toHaveLength(1);
    expect(headersAt().get('user-agent')).toMatch(/^UltimaVLESS\//);
    expect(headersAt().has('x-hwid')).toBe(false);
    expect(headersAt().has('x-device-os')).toBe(false);
    expect(seed.get).not.toHaveBeenCalled();
  });
  it('generates independent offline fixtures without reading the live identity or using the network', async () => {
    const profile = createDeviceTestProfile();
    expect(profile.hwid).toMatch(/^test-/);
    expect(createDeviceTestProfile().hwid).not.toBe(profile.hwid);
    expect(parseDeviceTestProfile(serializeDeviceTestProfile(profile))).toEqual(
      profile,
    );
    expect(seed.get).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(response());
    await service.fetchAndParse(URL, { sendHwid: true });
    expect(headersAt().get('x-hwid')).toBe(
      deriveSubscriptionHwid('private-test-seed', 'https://provider.example'),
    );
    expect(headersAt().get('x-hwid')).not.toBe(profile.hwid);
  });

  it('uses a stable identifier for an opted-in provider, but different IDs for different origins', async () => {
    fetchMock.mockImplementation(async () => response());
    for (const url of [
      URL,
      'https://provider.example/another',
      'https://other.example/sub',
    ]) {
      await service.fetchAndParse(url, { sendHwid: true });
    }
    const first = headersAt().get('x-hwid');
    expect(first).toMatch(/^[a-zA-Z0-9=-]{10,64}$/);
    expect(first).toBe(
      deriveSubscriptionHwid('private-test-seed', 'https://provider.example'),
    );
    expect(first).toBe(headersAt(1).get('x-hwid'));
    expect(first).not.toBe(headersAt(2).get('x-hwid'));
    expect(headersAt().has('x-device-os')).toBe(true);
    expect(first).not.toContain('private-test-seed');
  });
  it('keeps HWID on same-origin redirects and strips all device headers on cross-origin redirects', async () => {
    fetchMock
      .mockResolvedValueOnce(redirect('/new'))
      .mockResolvedValueOnce(redirect('https://other.example/sub'))
      .mockResolvedValueOnce(response());
    await service.fetchAndParse(URL, { sendHwid: true });
    expect(headersAt().get('x-hwid')).toBeTruthy();
    expect(headersAt(1).get('x-hwid')).toBe(headersAt().get('x-hwid'));
    for (const name of ['x-hwid', 'x-device-os', 'x-ver-os', 'x-device-model'])
      expect(headersAt(2).has(name)).toBe(false);
    expect(
      fetchMock.mock.calls.every(
        ([, options]) => options?.redirect === 'manual',
      ),
    ).toBe(true);
  });
  it.each([
    'https://translate.yandex.ru/translate?url=https%3A%2F%2Fprovider.example%2Fsub',
    'https://translated.turbopages.org/proxy_u/example',
  ])('never sends HWID through Yandex: %s', async (url) => {
    await expect(
      service.fetchAndParse(url, { sendHwid: true }),
    ).rejects.toThrow(HWID_PROXY_ERROR);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(seed.get).not.toHaveBeenCalled();
  });
  it('recognizes the LastDep-style HTTP 200 refusal before parsing dummy links', async () => {
    fetchMock.mockResolvedValueOnce(
      response(
        {
          'x-hwid-active': 'true',
          'x-hwid-not-supported': 'true',
          'x-hwid-limit': 'true',
        },
        BASE64_NOTICE,
      ),
    );
    await expect(service.fetchAndParse(URL)).rejects.toThrow(
      HWID_REQUIRED_ERROR,
    );
  });
  it('reports a rejected identifier rather than claiming that a device slot is available', async () => {
    fetchMock.mockResolvedValueOnce(
      response(
        { 'x-hwid-not-supported': 'true', 'x-hwid-limit': 'true' },
        BASE64_NOTICE,
      ),
    );
    await expect(
      service.fetchAndParse(URL, { sendHwid: true }),
    ).rejects.toThrow(HWID_REJECTED_ERROR);
  });
  it.each(['x-hwid-max-devices-reached', 'x-hwid-limit'])(
    'recognizes device limit (%s), even on HTTP errors',
    async (header) => {
      fetchMock.mockResolvedValueOnce(
        response({ [header]: 'true' }, BASE64_NOTICE, 403),
      );
      await expect(
        service.fetchAndParse(URL, { sendHwid: true }),
      ).rejects.toThrow(HWID_LIMIT_ERROR);
    },
  );
  it('does not interpret active HWID or false refusal flags as errors', async () => {
    fetchMock.mockResolvedValueOnce(
      response({
        'x-hwid-active': 'true',
        'x-hwid-limit': 'false',
        'x-hwid-not-supported': '0',
      }),
    );
    expect(await service.fetchAndParse(URL, { sendHwid: true })).toHaveLength(
      1,
    );
  });
  it('does not save notice servers even when a provider omits the HWID headers', async () => {
    fetchMock.mockResolvedValueOnce(response({}, BASE64_NOTICE));
    await expect(service.fetchAndParse(URL)).rejects.toThrow(
      PLACEHOLDER_SERVERS_ERROR,
    );
    fetchMock.mockResolvedValueOnce(
      response({}, encode(`${NOTICE}\n${VALID}`)),
    );
    expect(await service.fetchAndParse(URL)).toMatchObject([
      { address: 'a.example.com' },
    ]);
  });
  it('keeps explicit direct link imports unchanged and sends no device headers', async () => {
    expect(
      await service.fetchAndParse(NOTICE, { sendHwid: true }),
    ).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(seed.get).not.toHaveBeenCalled();
  });
});

describe('HWID preference IPC and localization', () => {
  it('accepts explicit booleans without silently opting old subscriptions in', () => {
    expect(normalizeAddSubscriptionPayload({ name: 'Test', url: URL })).toEqual(
      { name: 'Test', url: URL },
    );
    expect(
      normalizeAddSubscriptionPayload({
        name: 'Test',
        url: URL,
        sendHwid: true,
      }).sendHwid,
    ).toBe(true);
    expect(
      normalizeUpdateSubscriptionPayload({
        id: 'test',
        patch: { sendHwid: false },
      }).patch.sendHwid,
    ).toBe(false);
    expect(() =>
      normalizeAddSubscriptionPayload({
        name: 'Test',
        url: URL,
        sendHwid: 'true',
      }),
    ).toThrow();
    expect(() =>
      normalizeUpdateSubscriptionPayload({
        id: 'test',
        patch: { sendHwid: 'true' },
      }),
    ).toThrow();
  });
  it('localizes a provider refusal even with a subscription name prefix', () => {
    expect(localizeError(`Provider: ${HWID_REQUIRED_ERROR}`, 'ru')).toContain(
      'Эта подписка требует HWID',
    );
    expect(localizeError(HWID_LIMIT_ERROR, 'ru')).toContain(
      'Достигнут лимит устройств',
    );
  });
});
