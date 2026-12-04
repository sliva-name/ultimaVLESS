import type { ConflictingAppCategory } from '@/shared/views/tunEnvironment';

/**
 * Windows software that competes with UltimaVLESS for the routing table,
 * system proxy or Xray's own sockets. Image names are matched
 * case-insensitively against `tasklist`.
 *
 * `images` are user-level processes (GUI, tray, a tunnel process the GUI
 * started); closing them is what the user is offered. `services` are listed
 * so the user knows the product is present, but never terminated — the
 * service manager restarts them, and killing a tunnel service mid-flight can
 * leave its kill-switch firewall filters behind with no way back online.
 *
 * Whether a product is in the way right now (`detect`): a VPN client only
 * while its tunnel holds the default route — its GUI and services run with
 * the VPN off too; everything else (proxy clients, DPI tools, cores, VPNs
 * that work as a local proxy) whenever one of its `images` runs.
 * `tunnelAdapters` name the product's adapter, so a tunnel found in the
 * routing table is put under it rather than shown as an unknown one.
 */
export interface ConflictingAppDefinition {
  id: string;
  name: string;
  category: ConflictingAppCategory;
  images: string[];
  services?: string[];
  detect?: 'tunnel' | 'process';
  tunnelAdapters?: RegExp[];
}

export function detectionOf(
  definition: ConflictingAppDefinition,
): 'tunnel' | 'process' {
  return (
    definition.detect ?? (definition.category === 'vpn' ? 'tunnel' : 'process')
  );
}

export const CONFLICTING_APPS: readonly ConflictingAppDefinition[] = [
  // --- VPN clients: own tunnel adapter and default routes -----------------
  {
    id: 'openvpn',
    name: 'OpenVPN',
    category: 'vpn',
    images: ['openvpn-gui.exe', 'openvpn.exe', 'openvpnconnect.exe'],
    services: ['openvpnserv.exe', 'openvpnserv2.exe'],
    tunnelAdapters: [/OpenVPN/i],
  },
  {
    id: 'wireguard',
    name: 'WireGuard',
    category: 'vpn',
    // The manager, the UI and every tunnel run as `wireguard.exe` services.
    images: [],
    services: ['wireguard.exe'],
    tunnelAdapters: [/WireGuard/i],
  },
  {
    id: 'amneziawg',
    name: 'AmneziaWG',
    category: 'vpn',
    images: [],
    services: ['amneziawg.exe'],
    tunnelAdapters: [/AmneziaWG/i],
  },
  {
    id: 'amneziavpn',
    name: 'AmneziaVPN',
    category: 'vpn',
    images: ['amneziavpn.exe'],
    services: ['amneziavpn-service.exe'],
    tunnelAdapters: [/Amnezia/i],
  },
  {
    id: 'nordvpn',
    name: 'NordVPN',
    category: 'vpn',
    images: ['nordvpn.exe'],
    services: ['nordvpn-service.exe'],
    tunnelAdapters: [/NordLynx/i, /NordVPN/i],
  },
  {
    id: 'expressvpn',
    name: 'ExpressVPN',
    category: 'vpn',
    images: ['expressvpn.exe'],
    services: ['expressvpnservice.exe', 'expressvpnd.exe'],
    tunnelAdapters: [/ExpressVPN/i],
  },
  {
    id: 'protonvpn',
    name: 'Proton VPN',
    category: 'vpn',
    images: ['protonvpn.exe', 'protonvpn.client.exe'],
    services: ['protonvpnservice.exe', 'protonvpn.wireguardservice.exe'],
    tunnelAdapters: [/Proton ?VPN/i],
  },
  {
    id: 'windscribe',
    name: 'Windscribe',
    category: 'vpn',
    images: ['windscribe.exe'],
    services: ['windscribeservice.exe'],
    tunnelAdapters: [/Windscribe/i],
  },
  {
    id: 'surfshark',
    name: 'Surfshark',
    category: 'vpn',
    images: ['surfshark.exe'],
    services: ['surfshark.service.exe'],
    tunnelAdapters: [/Surfshark/i],
  },
  {
    id: 'cyberghost',
    name: 'CyberGhost',
    category: 'vpn',
    images: ['cyberghost.exe'],
    services: ['cyberghost.service.exe'],
    tunnelAdapters: [/CyberGhost/i],
  },
  {
    id: 'pia',
    name: 'Private Internet Access',
    category: 'vpn',
    images: ['pia-client.exe'],
    services: ['pia-service.exe'],
    tunnelAdapters: [/Private Internet Access/i],
  },
  {
    id: 'mullvad',
    name: 'Mullvad VPN',
    category: 'vpn',
    images: ['mullvad vpn.exe'],
    services: ['mullvad-daemon.exe'],
    tunnelAdapters: [/Mullvad/i],
  },
  {
    id: 'hotspotshield',
    name: 'Hotspot Shield',
    category: 'vpn',
    images: ['hotspotshield.exe'],
    tunnelAdapters: [/Hotspot ?Shield/i],
  },
  {
    id: 'tunnelbear',
    name: 'TunnelBear',
    category: 'vpn',
    images: ['tunnelbear.exe'],
    tunnelAdapters: [/TunnelBear/i],
  },
  {
    id: 'warp',
    name: 'Cloudflare WARP',
    category: 'vpn',
    images: ['cloudflare warp.exe'],
    services: ['warp-svc.exe'],
    // Adapter `CloudflareWARP`, driver "Cloudflare WARP Interface Tunnel".
    tunnelAdapters: [/Cloudflare ?WARP/i],
  },
  {
    id: 'adguardvpn',
    name: 'AdGuard VPN',
    category: 'vpn',
    images: ['adguardvpn.exe'],
    services: ['adguardvpnsvc.exe'],
    tunnelAdapters: [/AdGuard/i],
  },
  {
    id: 'kasperskyvpn',
    name: 'Kaspersky VPN',
    category: 'vpn',
    images: ['ksdeui.exe'],
    services: ['ksde.exe'],
    tunnelAdapters: [/Kaspersky/i],
  },
  {
    id: 'outline',
    name: 'Outline',
    category: 'vpn',
    images: ['outline.exe'],
    services: ['outlineservice.exe'],
    tunnelAdapters: [/Outline/i],
  },
  {
    id: 'psiphon',
    name: 'Psiphon',
    category: 'vpn',
    images: ['psiphon3.exe'],
    // Connects on launch and works as a system proxy, not a tunnel adapter.
    detect: 'process',
  },
  {
    id: 'lantern',
    name: 'Lantern',
    category: 'vpn',
    images: ['lantern.exe'],
    detect: 'process',
  },
  {
    id: 'radminvpn',
    name: 'Radmin VPN',
    category: 'vpn',
    images: ['radminvpn.exe'],
    services: ['rvcontrolsvc.exe'],
    tunnelAdapters: [/Radmin/i],
  },
  {
    id: 'hamachi',
    name: 'LogMeIn Hamachi',
    category: 'vpn',
    images: ['hamachi-2-ui.exe'],
    services: ['hamachi-2.exe'],
    tunnelAdapters: [/Hamachi/i],
  },
  {
    id: 'zerotier',
    name: 'ZeroTier',
    category: 'vpn',
    images: ['zerotier_desktop_ui.exe'],
    services: ['zerotier-one_x64.exe', 'zerotier-one_x86.exe'],
    tunnelAdapters: [/ZeroTier/i],
  },
  {
    id: 'tailscale',
    name: 'Tailscale',
    category: 'vpn',
    images: ['tailscale-ipn.exe'],
    services: ['tailscaled.exe'],
    // Takes the default route only with an exit node.
    tunnelAdapters: [/Tailscale/i],
  },
  {
    id: 'anyconnect',
    name: 'Cisco Secure Client (AnyConnect)',
    category: 'vpn',
    images: ['vpnui.exe'],
    services: ['vpnagent.exe'],
    tunnelAdapters: [/AnyConnect/i, /Cisco Secure Client/i],
  },
  {
    id: 'forticlient',
    name: 'FortiClient VPN',
    category: 'vpn',
    images: ['forticlient.exe', 'fortitray.exe'],
    tunnelAdapters: [/Forti/i],
  },
  {
    id: 'globalprotect',
    name: 'GlobalProtect',
    category: 'vpn',
    images: ['pangpa.exe'],
    services: ['pangps.exe'],
    tunnelAdapters: [/PANGP/i],
  },

  // --- Proxy clients: system proxy, their own TUN, or per-app redirection --
  {
    id: 'v2rayn',
    name: 'v2rayN',
    category: 'proxy',
    images: ['v2rayn.exe'],
  },
  {
    id: 'nekoray',
    name: 'NekoRay / NekoBox',
    category: 'proxy',
    images: ['nekoray.exe', 'nekobox.exe', 'nekobox_core.exe'],
  },
  {
    id: 'throne',
    name: 'Throne',
    category: 'proxy',
    images: ['throne.exe'],
  },
  {
    id: 'v2raytun',
    name: 'v2RayTun',
    category: 'proxy',
    // GUI plus the cores it ships under data\flutter_assets\assets\data:
    // xray\xraycore.exe and singbox\libhost.exe (started while connected).
    images: ['v2raytun.exe', 'xraycore.exe', 'libhost.exe'],
  },
  {
    id: 'hiddify',
    name: 'Hiddify',
    category: 'proxy',
    images: ['hiddify.exe', 'hiddifycli.exe', 'hiddify-cli.exe'],
    tunnelAdapters: [/Hiddify/i],
  },
  {
    id: 'clash',
    name: 'Clash / Clash Verge / Mihomo Party',
    category: 'proxy',
    images: [
      'clash for windows.exe',
      'clash-verge.exe',
      'clash verge.exe',
      'verge-mihomo.exe',
      'verge-mihomo-alpha.exe',
      'mihomo-party.exe',
    ],
    services: ['clash-verge-service.exe'],
  },
  {
    id: 'flclash',
    name: 'FlClash',
    category: 'proxy',
    images: ['flclash.exe', 'flclashcore.exe'],
  },
  {
    id: 'karing',
    name: 'Karing',
    category: 'proxy',
    images: ['karing.exe'],
  },
  {
    id: 'happ',
    name: 'Happ',
    category: 'proxy',
    images: ['happ.exe'],
  },
  {
    id: 'qv2ray',
    name: 'Qv2ray',
    category: 'proxy',
    images: ['qv2ray.exe'],
  },
  {
    id: 'v2raya',
    name: 'v2rayA',
    category: 'proxy',
    images: [],
    services: ['v2raya.exe'],
  },
  {
    id: 'shadowsocks',
    name: 'Shadowsocks',
    category: 'proxy',
    images: ['shadowsocks.exe'],
  },
  {
    id: 'proxifier',
    name: 'Proxifier',
    category: 'proxy',
    // Redirects other processes' sockets — including xray.exe's own dials.
    images: ['proxifier.exe'],
  },

  // --- DPI bypass via WinDivert: rewrites packets of every process ---------
  {
    id: 'zapret',
    name: 'zapret (winws)',
    category: 'dpi',
    images: ['winws.exe'],
  },
  {
    id: 'goodbyedpi',
    name: 'GoodbyeDPI',
    category: 'dpi',
    images: ['goodbyedpi.exe'],
  },
  {
    id: 'byedpi',
    name: 'ByeDPI',
    category: 'dpi',
    images: ['ciadpi.exe'],
  },
  {
    id: 'spoofdpi',
    name: 'SpoofDPI',
    category: 'dpi',
    images: ['spoofdpi.exe'],
  },

  // --- Proxy cores left running by another client ---------------------------
  {
    id: 'core-xray',
    name: 'Xray',
    category: 'core',
    images: ['xray.exe', 'v2ray.exe'],
  },
  {
    id: 'core-singbox',
    name: 'sing-box',
    category: 'core',
    images: ['sing-box.exe'],
  },
  {
    id: 'core-mihomo',
    name: 'Mihomo / Clash',
    category: 'core',
    images: ['mihomo.exe', 'clash.exe', 'clash-meta.exe'],
  },
  {
    id: 'core-tun2socks',
    name: 'tun2socks',
    category: 'core',
    images: ['tun2socks.exe'],
  },
  {
    id: 'core-hysteria',
    name: 'Hysteria',
    category: 'core',
    images: ['hysteria.exe'],
  },
];
