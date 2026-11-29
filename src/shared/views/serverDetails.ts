/**
 * One server's parameters for its details card. Main sends them on request,
 * for a single server: the snapshot itself never carries credentials.
 */

/** How each outbound protocol is written in the UI. */
export const PROTOCOL_NAMES: Record<string, string> = {
  vless: 'VLESS',
  vmess: 'VMess',
  trojan: 'Trojan',
  shadowsocks: 'Shadowsocks',
  hysteria: 'Hysteria',
  wireguard: 'WireGuard',
  socks: 'SOCKS',
  http: 'HTTP',
  masque: 'MASQUE',
};

/** Protocols whose own transport the UI does not name ("SOCKS", not "SOCKS · TCP"). */
export const PROTOCOLS_WITHOUT_TRANSPORT: ReadonlySet<string> = new Set([
  'shadowsocks',
  'hysteria',
  'wireguard',
  'socks',
  'http',
  'masque',
]);

export type ServerDetailKey =
  | 'protocol'
  | 'address'
  | 'port'
  | 'username'
  | 'userId'
  | 'password'
  | 'method'
  | 'encryption'
  | 'flow'
  | 'transport'
  | 'security'
  | 'sni'
  | 'fingerprint'
  | 'alpn'
  | 'host'
  | 'path'
  | 'serviceName'
  | 'mode'
  | 'publicKey'
  | 'shortId'
  | 'spiderX'
  | 'obfs'
  | 'obfsPassword'
  | 'bandwidthUp'
  | 'bandwidthDown'
  | 'wgPrivateKey'
  | 'wgAddress'
  | 'wgEndpoint'
  | 'wgPublicKey'
  | 'wgPreSharedKey'
  | 'mtu';

export interface ServerDetailField {
  key: ServerDetailKey;
  value: string;
  /** A credential: masked until the viewer asks to see it. */
  secret?: boolean;
  /** Not the server's own: this device's settings supply it. */
  fromDevice?: boolean;
}

/** "Connect through": the first server of a two-server proxy chain. */
export interface ServerChainView {
  /** The server this one is reached through; null: directly. */
  viaId: string | null;
  /** The chosen server is gone from the list, so connecting fails. */
  viaMissing?: boolean;
  /**
   * Why it cannot go through another server: WireGuard has no `dialerProxy`,
   * a JSON config may dial through an outbound of its own, and another
   * server already goes through this one (chains stay two long).
   */
  blocked?: 'wireguard' | 'ownDialer' | 'usedAsVia';
  /** The servers it can go through. */
  options: Array<{ id: string; name: string; protocol: string }>;
}

export interface ServerDetails {
  /** Only the parameters this server has, in reading order. */
  fields: ServerDetailField[];
  /** The link it was parsed from; absent for JSON servers and older entries. */
  shareLink?: string;
  /** JSON-subscription servers: the provider's Xray config, pretty-printed. */
  rawConfig?: string;
  chain?: ServerChainView;
}
