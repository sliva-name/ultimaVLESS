# Windows TUN Kill Switch

The desktop client uses Windows Filtering Platform (WFP) directly. Windows Base Filtering Engine (BFE) must be running. The app does not change Microsoft Defender Firewall profiles. The setting is opt-in and applies to TUN sessions on Windows x64.

## Lifetime and scope

1. After elevation and startup recovery, the client records a recovery marker in user data. It installs default blocks on the IPv4 and IPv6 ALE connect and receive/accept layers before stopping the previous core. Any failure to set up the policy aborts connection.
2. Each replacement occurs in a single transaction in the UltimaVLESS sublayer. The base policy is static. BFE retains it after a process exits, including abnormal exit. The policy ends on manual release, a BFE restart or a Windows restart. It does not cover boot, the time before the initial transaction commits, or privileged changes to WFP by other software.
3. Allowed traffic includes loopback, DHCP client traffic attributed to the system svchost executable, and scoped IPv6 neighbor discovery. DHCP renewals may use unicast. Only the bundled Xray executable can reach the authorized first hop on the specified IP and TCP/UDP port. A hostname is resolved by the helper with a dynamic exception for HTTPS to a configured DNS IP. That resolver sees the VPN server name. There is no plaintext DNS fallback.
4. After Xray starts, the helper checks the Wintun adapter, alias and local address. Traffic on that interface is authorized by interface LUID and local address. By default the block suspends public exclusions and prevents physical LAN access, independent connectivity probes, port hopping and additional peer endpoints. Strict WireGuard requires one peer. The client pins the peer endpoint to the authorized IP and port. The system-wide block can interrupt remote desktop sessions. Only enable it where you have local access.
5. The block stays in place during server switches, cancellation, failures, updates and elevation hand-offs. Closing the window hides the client in the tray. **Quit** in the tray menu stops the tunnel and releases the block even during a reconnect. **Disconnect** while connected and **Allow direct access** after a failure also release the block. Release removes only the application's own filter keys and sublayer.
6. On confirmed Windows shutdown, restart or sign-out the client attempts a synchronous TUN stop and WFP release without a UAC prompt. Cancelling shutdown leaves the connection alone. If Windows terminates the client early or the helper fails, the marker remains for recovery. An unknown recovery state does not establish that the block is working.

### Optional exceptions

Enable **Allow exceptions with Kill Switch** for structured profiles. With at least one exclusion, the client opens a dynamic WFP session only after attaching the TUN. It permits TCP and UDP from the elevated bundled Xray executable. Xray matches the configured processes, domains and IPs. Its health checks and DNS stay on the VPN, unmatched internet traffic uses the proxy and the implicit LAN bypass becomes a block. SSH has no HTTP Host or TLS SNI, so add its IP for WSL. Raw JSON profiles, including a raw first hop, cannot use this option.

The helper holds handles to the client and active core. If either exits or the helper stops, its temporary filters disappear independently of the static block. On a server switch the client stops the helper before replacing the policy. WFP checks the executable path and administrator token. A second elevated instance at that path also matches during the session. The process handles limit the lifetime of those permissions.

### Recovery

New session markers record the Windows boot identifier when the OS supplies one. A different boot identifier clears an obsolete marker. On upgrade, a legacy marker stays in recovery and is stamped for expiry at the next confirmed reboot. If the identifier is unavailable or the helper cannot read the policy, recovery may still require an elevated check. A request to release protection via UAC expires after 90 seconds. Retry if the prompt has expired.

Install the application in an administrator-controlled directory on shared computers. The helper loads its imported DLLs from the system directory. This does not protect the executable itself if someone can replace files in the installation directory.

If a tunnel probe fails, the protected client checks the Windows IPv4 default route outside TUN and respects the selected adapter. A WSL address alone cannot trigger failover. If the route is missing or unreadable, the monitor defers switching until a later check. A valid route can still outlast an upstream outage. Kill Switch does not send direct connectivity probes to distinguish that case.

Microsoft documents [WFP object lifetimes and transactions](https://learn.microsoft.com/en-us/windows/win32/fwp/object-management) and [ALE flow reauthorization after policy changes](https://learn.microsoft.com/en-us/windows/win32/fwp/ale-re-authorization).

## Verification

- `npm run build:kill-switch` uses MSVC and runs offline filter construction and DNS parsing checks.
- `resources\bin\ultima-wfp.exe status` reads the sublayer. `check-tun` inspects the active adapter. Both return exit code 0 on success.
- In an elevated shell with no Kill Switch sublayer, `resources\bin\ultima-wfp.exe validate-policy` asks BFE to validate policy changes in a transaction that is always aborted. This does not test packet delivery.
- Use a disposable Windows VM with local console access for live policy verification. Capture traffic outside the guest on each uplink.

Emergency recovery from a local administrator console is `resources\bin\ultima-wfp.exe unlock` from the installed app directory. Restarting Windows also clears static filters. Never remove unrelated WFP rules.
