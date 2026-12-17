#!/bin/bash
# Compile the native host and packet provider. Does not install a system
# extension, request VPN approval or modify the build machine's routes.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
out="$root/release/mac-vpn-native"
mkdir -p "$out"
inc="$(node -p "require('path').resolve(process.execPath, '../../include/node')")"
test -f "$inc/node_api.h"
export MACOSX_DEPLOYMENT_TARGET=13.0
export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
export CGO_ENABLED=1
cd native/macos/core
go mod verify
for cpu in "$@"; do
  case "$cpu" in
    arm64) arch=arm64 ;;
    x64) arch=x86_64 ;;
    *) echo "Unsupported CPU $cpu" >&2; exit 1 ;;
  esac
  dest="$out/$cpu"
  mkdir -p "$dest"
  GOARCH="$([ "$cpu" = x64 ] && echo amd64 || echo arm64)" \
    CC="/usr/bin/clang -arch $arch" \
    go build -mod=readonly -trimpath -buildmode=c-archive -ldflags="-s -w" -o "$dest/uvcore.a" .
  flags=(-arch "$arch" -O2 -fobjc-arc -fblocks -framework Foundation -framework NetworkExtension -framework Security)
  xcrun clang "../PacketTunnel.m" "$dest/uvcore.a" -I"$dest" "${flags[@]}" \
    -framework CoreFoundation -framework SystemConfiguration -framework Network -framework IOKit \
    -lresolv -o "$dest/PacketTunnel"
  xcrun clang "../Host.m" -I"$inc" "${flags[@]}" -framework SystemExtensions \
    -bundle -undefined dynamic_lookup -o "$dest/ultima-vpn.node"
  file "$dest/PacketTunnel" "$dest/ultima-vpn.node"
  if [[ "$arch" = "$(uname -m)" ]]; then
    node -e "const api = require(process.argv[1]); if (api.available || typeof api.request !== 'function') process.exit(1)" "$dest/ultima-vpn.node"
  fi
done
go test -race -mod=readonly -timeout 120s ./...
