/**
 * Windows TUN environment as the settings UI sees it: the adapters Xray can be
 * bound to, and third-party VPN/proxy software that fights over the same
 * routes and sockets.
 */

/** How an adapter is presented; only `physical` ones are preferred automatically. */
export type NetworkAdapterKind = 'physical' | 'virtual' | 'vpn';

export interface NetworkAdapterView {
  /** Windows adapter name (alias) — the value stored in `tunOutboundInterface`. */
  name: string;
  /** Driver description (`Intel(R) Wi-Fi 6E AX210`), when it could be read. */
  description: string | null;
  ipv4: string[];
  /** IPv4 default gateway, or null when this adapter cannot reach the internet. */
  gateway: string | null;
  kind: NetworkAdapterKind;
  /** The adapter automatic selection would use right now. */
  isAutomaticChoice: boolean;
}

export interface NetworkAdapterList {
  /** False on platforms where the outbound adapter is not user-selectable. */
  supported: boolean;
  adapters: NetworkAdapterView[];
}

/**
 * `vpn` — a tunnel of its own; `proxy` — redirects other apps' connections;
 * `dpi` — packet-level DPI bypass (WinDivert) that rewrites Xray's traffic;
 * `core` — a standalone Xray/sing-box/mihomo started by another client.
 */
export type ConflictingAppCategory = 'vpn' | 'proxy' | 'dpi' | 'core';

export interface ConflictingAppProcess {
  pid: number;
  image: string;
}

/** Upper bound of a conflicting app id, also checked on renderer input. */
export const MAX_CONFLICTING_APP_ID_LENGTH = 64;

/** Another VPN's adapter that has taken the IPv4 default route. */
export interface ConflictingTunnelView {
  /** Adapter alias, else its driver description. */
  name: string;
  description: string | null;
}

export interface ConflictingAppView {
  /** Catalog id; `tunnel:<adapter>` for a tunnel of an unknown product. */
  id: string;
  name: string;
  category: ConflictingAppCategory;
  /** User-level processes UltimaVLESS may terminate on request. */
  processes: ConflictingAppProcess[];
  /**
   * Background services of the same product. They are never terminated: the
   * service manager restarts them, and killing a tunnel service can leave its
   * kill-switch firewall rules behind. The user disconnects in that app.
   */
  services: ConflictingAppProcess[];
  /** Its tunnels that hold the default route right now. */
  tunnels: ConflictingTunnelView[];
  /**
   * In TUN's way right now: a VPN while its tunnel holds the default route,
   * anything else while its own process runs. An installed VPN with the VPN
   * off — services running, GUI open or not — is found but not active.
   */
  active: boolean;
}

export interface ConflictingAppsScan {
  supported: boolean;
  /** Everything found, active or not; the home banner shows active ones. */
  apps: ConflictingAppView[];
}

/**
 * The check main runs alongside each TUN connect attempt (and again when it
 * fails), carried to the renderer in the app snapshot.
 */
export interface TunConflictCheck {
  /**
   * New for every attempt; hiding the "resolved" line keys on it. Hiding the
   * conflict line keys on the app ids instead, so it outlives the attempt.
   */
  id: number;
  /** Null until the first scan of this attempt finishes. */
  scan: ConflictingAppsScan | null;
  /** The user closed at least one app since the attempt started. */
  resolved: boolean;
}

export interface CloseConflictingAppResult {
  /** True when none of the app's closable processes is still running. */
  closed: boolean;
  /** Processes that survived termination (access denied, protected, ...). */
  remaining: ConflictingAppProcess[];
  /** Fresh scan after the attempt, so the UI can redraw without a second call. */
  scan: ConflictingAppsScan;
}
