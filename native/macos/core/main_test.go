package main

import (
	"net/netip"
	"strings"
	"testing"

	"github.com/xtls/xray-core/core"
)

const sample = `{"inbounds":[{"protocol":"tun","tag":"tun-in","port":0,"settings":{"name":"utun","mtu":1400}}],"outbounds":[{"tag":"proxy","protocol":"vless","streamSettings":{"security":"tls","tlsSettings":{"serverName":"vpn.example"}},"settings":{"address":"192.0.2.1","port":443,"id":"d210be0d-a4e7-459f-8121-9ae011f38891","encryption":"none"}}]}`

func TestStrictConfig(t *testing.T) {
	if _, err := core.LoadConfig("json", strings.NewReader(sample)); err != nil {
		t.Fatal(err)
	}
	if err := validate([]byte(sample), true); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		strings.Replace(sample, "tun", "http", 1),
		strings.Replace(sample, "vless", "freedom", 1),
		strings.Replace(sample, "\"mtu\"", "\"autoOutboundsInterface\"", 1),
		strings.Replace(sample, "{", "{\"env\":{},", 1),
		strings.Replace(sample, "{", "{\"api\":{},", 1),
	} {
		if validate([]byte(bad), true) == nil {
			t.Fatal("unsafe provider config accepted")
		}
	}
}

func TestFirstHop(t *testing.T) {
	defer stop()
	a := netip.MustParseAddrPort("[2001:db8::1]:443")
	allowed.Store(&a)
	if filter("tcp", a.String(), nil) != nil {
		t.Fatal("pinned entry denied")
	}
	for _, address := range []string{"[2001:db8::1]:444", "[2001:db8::2]:443", "192.0.2.1:443", "example.org:443"} {
		if filter("udp", address, nil) == nil {
			t.Fatal("unexpected permit", address)
		}
	}
	stop()
	if filter("tcp", a.String(), nil) == nil {
		t.Fatal("old permit retained")
	}
}
