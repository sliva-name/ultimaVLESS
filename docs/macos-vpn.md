# macOS VPN integration

**Status** — UltimaVLESS currently controls the system proxy on macOS. Applications can bypass a proxy. The settings page keeps TUN and Kill Switch unavailable.

The bundled [Xray 26.11.9 Darwin implementation](https://github.com/XTLS/Xray-core/blob/v26.11.9/proxy/tun/tun_darwin.go) supports a utun interface. Opening this device alone leaves routing, DNS, protection across process exits and authorization to the client.

## Proposed integration for direct distribution

- Package a signed Network Extension system extension with a native `NEPacketTunnelProvider`. Apple specifies the packaging and signing options in [TN3134](https://developer.apple.com/documentation/technotes/tn3134-network-extension-provider-deployment). The current Electron distribution needs a native host bridge, matching Network Extension entitlements and provisioning, extension activation, user consent, signing and notarization.
- Manage the VPN configuration with `NETunnelProviderManager`. Expose the installed provider, approval, tunnel state and active policy to Electron. Use Keychain references for secrets and authenticated provider messages for server changes. Keep elevated access out of the renderer.
- Run a compatible packet-processing core in the provider and integrate with the public packet flow API. The existing external Xray executable opens its own interface. A provider adapter is needed to exchange packets without private file descriptor access or competing route managers.
- Supply IPv4 and IPv6 routes and tunnel DNS through `NEPacketTunnelNetworkSettings`. Request `includeAllNetworks` for strict mode on supported systems. Suspend split routes, keep only the required VPN transport outside the tunnel and handle endpoint resolution before each switch. Document the [system traffic Apple always excludes](https://developer.apple.com/documentation/networkextension/routing-your-vpn-network-traffic), including network setup and captive portal negotiation.
- Keep the same provider and network settings alive across server changes. While a new transport is unavailable, discard outgoing packets in the provider. Restore forwarding after tunnel validation. Closing the Electron window should leave the VPN configuration intact.

A disconnected provider, revoked approval and a stopped system extension require separate handling. The UI can claim protection only for states where macOS enforcement is confirmed. A signed build on macOS and evidence of the behavior through provider failure, sleep and network changes are still required before enabling the feature.
