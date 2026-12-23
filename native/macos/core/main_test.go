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

func TestLegacyUDPProxy(t *testing.T) {
	proxy := strings.Split(strings.Split(sample, `"outbounds":[`)[1], `]}`)[0]
	tcp := strings.Replace(proxy, `"settings":{`, `"settings":{"multiplex":{"maxInnerConns":8},`, 1)
	udp := strings.Replace(proxy, `"proxy"`, `"proxy-udp"`, 1)
	compiled := func(second string) []byte {
		return []byte(strings.Replace(sample, proxy, tcp+","+second, 1))
	}
	if err := validate(compiled(udp), true); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		strings.Replace(udp, "192.0.2.1", "192.0.2.2", 1),
		strings.Replace(udp, "vless", "freedom", 1),
		strings.Replace(udp, "vpn.example", "other.example", 1),
	} {
		if validate(compiled(bad), true) == nil {
			t.Fatal("accepted a different UDP proxy")
		}
	}
}

func TestProxyCounters(t *testing.T) {
	cfg, err := core.LoadConfig("json", strings.NewReader(`{"stats":{}}`))
	if err != nil {
		t.Fatal(err)
	}
	engine, err := core.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	instance = engine
	defer stop()
	upload, err := engine.Stats.RegisterCounter("outbound>>>proxy>>>traffic>>>uplink")
	if err != nil {
		t.Fatal(err)
	}
	upload.Add(37)
	udp, err := engine.Stats.RegisterCounter("outbound>>>proxy-udp>>>traffic>>>uplink")
	if err != nil {
		t.Fatal(err)
	}
	udp.Add(12)
	if counter("uplink") != 49 || counter("downlink") != 0 {
		t.Fatal("proxy traffic counters are unavailable or mixed")
	}
	stop()
	if counter("uplink") != 0 {
		t.Fatal("stale traffic after stop")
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
