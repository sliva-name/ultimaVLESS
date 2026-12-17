import os from 'os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isHostInternetUnavailable } from '@/main/services/connectionMonitor/healthProbe';
import {
  probeDirectInternetConnectivity,
  probeInternetFromLocalAddresses,
} from '@/main/services/networkProbe';
import { tunRouteService } from '@/main/services/TunRouteService';
import {
  TUN_ADDRESS,
  TUN_INTERFACE_NAME,
} from '@/main/services/tunRoute/constants';

vi.mock('@/main/services/networkProbe', () => ({
  probeDirectInternetConnectivity: vi.fn(async () => true),
  probeHttpThroughProxy: vi.fn(),
  probeInternetFromLocalAddresses: vi.fn(async () => true),
  probeTcpPort: vi.fn(),
}));
vi.mock('@/main/services/TunRouteService', () => ({
  tunRouteService: { getUplinkAddress: vi.fn() },
}));

const uplinkProbe = vi.mocked(probeInternetFromLocalAddresses);
const uplinkAddress = vi.mocked(tunRouteService.getUplinkAddress);

function ipv4(address: string): os.NetworkInterfaceInfo {
  return {
    address,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: `${address}/24`,
  };
}

function stubInterfaces(
  interfaces: Record<string, os.NetworkInterfaceInfo[]>,
): void {
  vi.spyOn(os, 'networkInterfaces').mockReturnValue(interfaces);
}

afterEach(() => {
  vi.restoreAllMocks();
  uplinkAddress.mockReset();
  vi.mocked(probeDirectInternetConnectivity).mockClear();
  uplinkProbe.mockReset();
  uplinkProbe.mockResolvedValue(true);
});

describe('host internet check in TUN mode', () => {
  it('recognizes an IPv6-only uplink without sending a direct probe', async () => {
    const address = '2001:db8::10';
    stubInterfaces({
      Ethernet: [{ ...ipv4(address), family: 'IPv6', scopeid: 0 }],
    });
    uplinkAddress.mockResolvedValueOnce(null).mockResolvedValueOnce(address);
    await expect(isHostInternetUnavailable('tun', 'win32', true)).resolves.toBe(true);
    await expect(isHostInternetUnavailable('tun', 'win32', true)).resolves.toBe(false);
    expect(uplinkAddress.mock.calls).toEqual([['IPv6'], ['IPv6']]);
    expect(uplinkProbe).not.toHaveBeenCalled();
    expect(probeDirectInternetConnectivity).not.toHaveBeenCalled();
  });

  it('does not misread the Kill Switch as loss of the uplink', async () => {
    stubInterfaces({ Ethernet: [ipv4('192.0.2.10')] });
    uplinkAddress.mockResolvedValue('192.0.2.10');
    uplinkProbe.mockResolvedValue(false);
    await expect(isHostInternetUnavailable('tun', 'win32', true)).resolves.toBe(
      false,
    );
    expect(uplinkProbe).not.toHaveBeenCalled();
    stubInterfaces({});
    await expect(isHostInternetUnavailable('tun', 'win32', true)).resolves.toBe(
      true,
    );
    expect(uplinkAddress).toHaveBeenCalledTimes(1);
  });

  it('defers switching with only WSL and TUN, then sees the returning uplink without a direct probe', async () => {
    const remaining = {
      [TUN_INTERFACE_NAME]: [ipv4(TUN_ADDRESS)],
      'vEthernet (WSL (Hyper-V firewall))': [ipv4('172.24.0.1')],
    };
    stubInterfaces(remaining);
    uplinkAddress.mockResolvedValueOnce(null).mockResolvedValue('192.0.2.10');
    const offline = () => isHostInternetUnavailable('tun', 'win32', true);
    await expect(offline()).resolves.toBe(true);
    // A stale route without the corresponding local address is unusable.
    await expect(offline()).resolves.toBe(true);
    stubInterfaces({ ...remaining, Ethernet: [ipv4('192.0.2.10')] });
    await expect(offline()).resolves.toBe(false);
    expect(uplinkProbe).not.toHaveBeenCalled();
    expect(probeDirectInternetConnectivity).not.toHaveBeenCalled();
  });

  it('defers when an adapter retains its address but loses its gateway under Kill Switch', async () => {
    stubInterfaces({ 'Wi-Fi': [ipv4('192.0.2.10')] });
    uplinkAddress.mockResolvedValue(null);
    await expect(isHostInternetUnavailable('tun', 'win32', true)).resolves.toBe(
      true,
    );
    expect(uplinkProbe).not.toHaveBeenCalled();
    expect(probeDirectInternetConnectivity).not.toHaveBeenCalled();
  });

  it('is offline without a non-TUN address, before any probe', async () => {
    stubInterfaces({
      [TUN_INTERFACE_NAME]: [ipv4(TUN_ADDRESS)],
      'Беспроводная сеть': [ipv4('169.254.10.20')],
    });

    await expect(isHostInternetUnavailable('tun', 'win32')).resolves.toBe(true);
    expect(uplinkProbe).not.toHaveBeenCalled();
  });

  it('on Windows is offline when the adapter keeps its address but the uplink is gone', async () => {
    stubInterfaces({
      [TUN_INTERFACE_NAME]: [ipv4(TUN_ADDRESS)],
      'Беспроводная сеть': [ipv4('192.168.0.105')],
    });
    uplinkProbe.mockResolvedValue(false);

    await expect(isHostInternetUnavailable('tun', 'win32')).resolves.toBe(true);
    expect(uplinkProbe).toHaveBeenCalledWith(['192.168.0.105']);
    expect(uplinkAddress).not.toHaveBeenCalled();
  });

  it('on Windows is online when a bound probe gets through', async () => {
    stubInterfaces({
      'Беспроводная сеть': [ipv4('192.168.0.105')],
      'vEthernet (Default Switch)': [ipv4('172.20.0.1')],
    });

    await expect(isHostInternetUnavailable('tun', 'win32')).resolves.toBe(
      false,
    );
    expect(uplinkProbe).toHaveBeenCalledWith(['192.168.0.105', '172.20.0.1']);
  });

  it('ignores the Mac packet tunnel and local bridges while the uplink is down', async () => {
    const virtual = {
      utun7: [ipv4('172.19.0.1')],
      bridge100: [ipv4('192.168.64.1')],
    };
    const offline = () => isHostInternetUnavailable('tun', 'darwin', true);
    stubInterfaces(virtual);
    await expect(offline()).resolves.toBe(true);
    stubInterfaces({
      ...virtual,
      en0: [{ ...ipv4('fe80::a'), family: 'IPv6', scopeid: 4 }],
    });
    await expect(offline()).resolves.toBe(true);
    stubInterfaces({
      ...virtual,
      en0: [{ ...ipv4('2001:db8::1'), family: 'IPv6', scopeid: 4 }],
    });
    await expect(offline()).resolves.toBe(false);
    expect(uplinkProbe).not.toHaveBeenCalled();
    expect(probeDirectInternetConnectivity).not.toHaveBeenCalled();
  });

  it('elsewhere trusts the adapter address: a bound socket would enter TUN', async () => {
    stubInterfaces({ en0: [ipv4('192.168.0.105')] });

    await expect(isHostInternetUnavailable('tun', 'darwin')).resolves.toBe(
      false,
    );
    expect(uplinkProbe).not.toHaveBeenCalled();
  });
});
