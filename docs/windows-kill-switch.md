# Windows TUN Kill Switch

The desktop client uses Windows Filtering Platform (WFP) directly. Windows Base Filtering Engine (BFE) must be running. The app does not change Microsoft Defender Firewall profiles. The setting is opt-in and applies to TUN sessions on Windows x64.

## Lifetime and scope

1. After elevation and startup recovery, the client records a recovery marker in user data. It installs default blocks on the IPv4 and IPv6 ALE connect and receive/accept layers before stopping the previous core. Any failure to set up the policy aborts connection.
2. Each replacement occurs in a single transaction in the UltimaVLESS sublayer. The Windows policy is static. BFE retains it after a process exits, including abnormal exit. The policy ends on manual release, a BFE restart or a Windows restart. It does not cover boot, the time before the initial transaction commits, or privileged changes to WFP by other software.
3. Allowed traffic includes loopback, DHCP client traffic and IPv6 neighbor discovery. Only the bundled Xray executable can reach the authorized first hop on the specified IP and TCP/UDP port. A hostname is resolved by the helper with a dynamic exception for HTTPS to a configured DNS IP. That resolver sees the VPN server name. There is no plaintext DNS fallback.
4. After Xray starts, the helper checks the Wintun adapter, alias and local address. Traffic on that interface is authorized by interface LUID and local address. Public split-routing exclusions are suspended. Physical LAN access, independent connectivity probes, port hopping, additional peer endpoints and other direct connections are blocked. Profiles requiring multiple physical endpoints may fail. The system-wide block can interrupt remote desktop sessions. Only enable it where you have local access.
5. The client keeps the block on failed startup, validation failure, cancellation, loss of the server, Xray failure, app quit and update. Reconnect in TUN mode or deliberately release the block with Disconnect or Allow direct access. Release removes only the application's own filter keys and sublayer. An unknown recovery state does not establish that the block is working.

If a tunnel probe fails, the protected client checks the Windows IPv4 default route outside TUN and respects the selected adapter. A WSL address alone cannot trigger failover. If the route is missing or unreadable, the monitor defers switching until a later check. A valid route can still outlast an upstream outage. Kill Switch does not send direct connectivity probes to distinguish that case.

Microsoft documents [WFP object lifetimes and transactions](https://learn.microsoft.com/en-us/windows/win32/fwp/object-management) and [ALE flow reauthorization after policy changes](https://learn.microsoft.com/en-us/windows/win32/fwp/ale-re-authorization).

## Verification

See the [manual test cases in Russian](windows-kill-switch-test-cases.ru.md) for capture setup, failover scenarios, acceptance criteria and recovery steps.

- `npm run build:kill-switch` uses MSVC and runs offline filter construction and DNS parsing checks.
- `resources\bin\ultima-wfp.exe status` reads the sublayer. `check-tun` inspects the active adapter. Both return exit code 0 on success.
- In an elevated shell with no Kill Switch sublayer, `resources\bin\ultima-wfp.exe validate-policy` asks BFE to validate policy changes in a transaction that is always aborted. This does not test packet delivery.
- For a live test use a disposable Windows VM with console access. Record both IPv4 and IPv6 egress on its uplink from the host. Exercise new and established TCP and UDP flows, DNS, a second uplink and an explicit physical-interface bind. Verify that only the documented exceptions leave the physical NIC during the following sequence.

| Scenario | Expected result |
| --- | --- |
| Connect with an IP, then with a hostname | VPN traffic works. Only the latter requires bootstrap DoH. |
| Stop the first VPN server while a backup works | No direct requests appear between the two encrypted sessions. |
| Stop all servers, cancel a switch or terminate Xray | Ordinary internet access stays blocked. |
| Terminate the client and Xray, then restart the client | The policy remains and the client offers recovery even with an empty catalog. |
| Decline elevation for release | Recovery remains available. |
| Select Allow direct access or explicitly disconnect a working session | Status becomes off and ordinary connectivity returns. |

Emergency recovery from a local administrator console is `resources\bin\ultima-wfp.exe unlock` from the installed app directory. Restarting Windows also clears static filters. Never remove unrelated WFP rules.
