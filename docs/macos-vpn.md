# TUN and Kill Switch on macOS

The standard macOS downloads and development builds use the system proxy. Applications can bypass a proxy. The separate VPN build requires macOS 13 or later, a signed host, a signed packet tunnel system extension and user approval. The same source supports Intel and Apple Silicon.

## Using the VPN build

Move UltimaVLESS to Applications before launching it. In **Settings → Mode and network**, select **TUN**, enable **Kill Switch** if desired and save. Connect with a structured server profile. Approve the extension and the VPN configuration when macOS asks. If approval times out, finish it in System Settings and reconnect. Apple may require a restart after an extension update.

Protection starts once macOS has connected the VPN and the provider has confirmed its policy. It does not cover the initial approval window. Enabling Kill Switch on an existing ordinary tunnel requires macOS to replace that session. During this transition traffic may go directly until the new VPN is connected. Changing servers within strict mode keeps the same VPN session. While no verified transport is available, the provider drops packets. In strict mode the client suspends bypass rules and keeps the tunnel in this blocking state after a failed connection or normal app exit.

Choose **Disconnect** or **Allow direct access** to release protection. If the client is unavailable, stopping UltimaVLESS VPN in System Settings also restores ordinary network access. Stop the VPN before uninstalling or switching to the proxy build.

**Limits.** Apple always excludes some [system traffic](https://developer.apple.com/documentation/networkextension/routing-your-vpn-network-traffic), including network setup and captive portal negotiation. A disconnected VPN, termination of the extension itself, revoked permission or a reboot can restore direct connectivity. The app checks provider state and withdraws its active indicator if verification fails. This build has no always-on policy across reboot. Signed installation, live packet capture during failover, sleep and recovery on hardware still need verification.

## How it works

- The Electron main process loads `ultima-vpn.node` only from packaged resources. The bridge checks the embedded bundle and host entitlements, activates the extension and manages only the UltimaVLESS VPN profile. It requests `includeAllNetworks` in strict mode with local network exclusion disabled.
- The provider installs IPv4 and IPv6 default routes and tunnel DNS. It exchanges packets over the public `NEPacketTunnelFlow` interface with [Xray-core 26.12.22](https://github.com/XTLS/Xray-core/blob/v26.12.22/proxy/tun/tun_darwin.go) via a private datagram socket pair. The provider has no proxy or management listeners.
- The system profile holds the policy and MTU. Server settings travel in memory via `NETunnelProviderSession`. The client rejects raw Xray JSON for this mode. The strict transport pins the first server IP and port, including the first hop of a chain. A strict WireGuard profile must have exactly one peer matching that endpoint. A server hostname requires a configured numeric DNS resolver supporting HTTPS. Bootstrap lookups occur in the provider while the packet flow is blocked.
- A successful HTTPS probe through Xray enables forwarding. The client reads counters from the embedded core. A local marker requests verification after a host restart. A surviving protected provider discards the old transport before the client offers recovery.

## Building for direct distribution

Use a Mac with Xcode command line tools, Node 24 with headers, npm and the Go version in `native/macos/core/go.mod`. Install project dependencies with `npm install`. Follow Apple's [provider deployment guide](https://developer.apple.com/documentation/technotes/tn3134-network-extension-provider-deployment) and [Network Extensions entitlement documentation](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.networking.networkextension).

Use a Developer ID Application certificate with its private key in the signing Mac's Keychain. Create Developer ID provisioning profiles for `com.ultima.vless` and `com.ultima.vless.PacketTunnel` under the same team. Both need `packet-tunnel-provider-systemextension`. The host also needs the System Extension installation capability. Enable App Groups in both profiles. The packaging check accepts the Mach service prefix `<TEAM_ID>.com.ultima.vless.vpn` or the team wildcard `<TEAM_ID>.*`.

| Environment variable | Value |
| --- | --- |
| `UV_APPLE_TEAM_ID` | Ten-character Apple team ID |
| `UV_MAC_IDENTITY` | Certificate holder and team, e.g. `Example Organization (ABCDE12345)`, omitting the Developer ID Application prefix |
| `UV_MAC_APP_PROFILE` | Absolute path to the host provisioning profile |
| `UV_MAC_VPN_PROFILE` | Absolute path to the provider provisioning profile |
| `UV_NOTARY_PROFILE` | Keychain profile for `notarytool`. Required for a notarized distribution archive |

Run `npm run package:mac:vpn -- arm64` or `npm run package:mac:vpn -- x64`. The script downloads the matching proxy binary and geo databases, builds the native code, signs the embedded extension before the app and verifies the signatures. The zip is under `release/<version>/vpn/<arch>/`. Without a notary profile the archive is for local validation only. The command never publishes artifacts.

The VPN distribution requires manual updates from the same signed distribution. The automatic updater is disabled because public Mac releases contain the proxy build.

CI compiles both native targets and runs the socket-pair tests with the race detector on the runner architecture. It checks both unsigned bundles and the architecture of each native executable. It does not install a system extension, configure a VPN, use Apple credentials or sign a release.
