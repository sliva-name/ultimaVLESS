# Linux TUN Kill Switch

Enable **Kill Switch** in **Settings → Mode and network** before connecting in TUN mode. The switch is off by default. Use a local session because blocking the LAN also breaks remote administration.

## Requirements

The host needs nftables with an `inet` output hook, the `nft` and `ip` utilities, Python 3 with its standard SSL module at `/usr/bin/python3` or `/bin/python3`, and the usual TUN privileges. PolicyKit authorizes a session controller separately from Xray. A replacement Xray process may need another prompt. Declining a prompt never causes a fallback to an unprotected connection.

## Policy and boundaries

The first successful nftables transaction starts protection. Launch, authorization and boot before that transaction are outside its scope. Each switch replaces the table in a single batch before stopping the previous core. A failed operation cancels the connection. Established sockets have no blanket exemption.

The controller owns `inet ultimavless_ks` and checks its chain and initiating user before replacing or removing it. The [nftables output hook](https://netfilter.org/projects/nftables/manpage.html) drops IPv4 and IPv6 packets from local applications by default. It leaves other tables in place. It permits the following traffic.

- Loopback, DHCP client ports for root or dedicated system accounts (systemd-network, dhcpcd, _dhcpcd), and IPv6 neighbor discovery.
- For a server name, a temporary marked root socket to a configured DNS IP over HTTPS. The resolver can see the server name. Failure to authenticate the resolver or obtain an IP stops the attempt. There is no plaintext fallback.
- Root-owned TCP and UDP sockets to the pinned first hop and port. Xray runs as root under PolicyKit. Other root processes can also use that specific destination. Strict WireGuard requires one peer with a pinned address and port. Port hopping can fail.
- The kernel interface index of the running TUN after verifying its device type, name, address and link state. An ordinary interface with the same name cannot take over that permission.

On hosts with systemd-resolved and resolvectl, the client asks Xray to [route system DNS to the TUN gateway](https://github.com/XTLS/Xray-core/blob/v26.12.22/proxy/tun/tun_linux.go). On other hosts a resolver reachable only on the physical LAN may stop working. The client never opens a general DNS exception.

Before accepting a DNS answer for the VPN server, the controller asks the kernel whether it has a route outside the tunnel. It can select an AAAA answer if IPv4 has no route. The client also checks individual next hops of multipath default routes when deciding whether to defer a switch.

The policy covers host output in the current network namespace. Forwarded packets, other namespaces, privileged firewall changes, an external ruleset flush and reboot are outside its scope. The session indicator reflects the last successful transaction. The client does not continuously audit changes by administrators or other firewall managers.

## Release and recovery

Server failures, failed switches, cancellation, Xray termination and app exit leave the block in place. Stopping the transport restores the base policy. The controller also attempts to remove temporary exceptions when its pipe closes or it receives SIGTERM. A root-owned file lock under /run serializes controllers. After a restart a local marker can indicate a possible block. The client waits for a deliberate reconnect or release before requesting elevated access again.

Use **Disconnect** or **Allow direct access** to release the block. If the client cannot run, reboot or use a local administrator console. Inspect `sudo nft list table inet ultimavless_ks` and confirm the `guard_v1_<uid>` output chain belongs to this session before running `sudo nft delete table inet ultimavless_ks`. This restores direct access. Leave unrelated firewall tables intact.
