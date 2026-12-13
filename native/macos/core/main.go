// Xray runs inside the packet tunnel provider. Its only inbound is the
// datagram pair connected to NEPacketTunnelFlow, never a public listener.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/miekg/dns"
	xnet "github.com/xtls/xray-core/common/net"
	"github.com/xtls/xray-core/common/platform"
	"github.com/xtls/xray-core/common/session"
	"github.com/xtls/xray-core/core"
	"github.com/xtls/xray-core/features/stats"
	_ "github.com/xtls/xray-core/main/distro/all"
	_ "github.com/xtls/xray-core/proxy/tun"
	"github.com/xtls/xray-core/transport/internet"
)

// The provider serializes all mutations. Probes may finish asynchronously.
var (
	mu       sync.Mutex
	instance *core.Instance
	allowed  atomic.Pointer[netip.AddrPort]
	denied   = errors.New("outside the VPN endpoint")
)

func filter(network, address string, _ syscall.RawConn) error {
	target := allowed.Load()
	if target == nil {
		return nil
	} // ordinary, non-strict session
	ap, err := netip.ParseAddrPort(address)
	if err != nil || !target.IsValid() || ap != *target {
		return denied
	}
	return nil
}

func init() {
	allowed.Store(&netip.AddrPort{})
	if err := internet.RegisterDialerController(filter); err != nil {
		panic(err)
	}
}

func stop() {
	mu.Lock()
	defer mu.Unlock()
	allowed.Store(&netip.AddrPort{})
	if instance != nil {
		instance.Close()
		instance = nil
	}
}

func start(fd int, assets string, config []byte, endpoint string, strict bool) error {
	mu.Lock()
	defer mu.Unlock()
	if instance != nil || fd < 0 {
		return denied
	}
	if err := validate(config, strict); err != nil {
		return err
	}
	if err := os.Setenv(platform.AssetLocation, assets); err != nil {
		return err
	}
	if err := os.Setenv(platform.TunFdKey, strconv.Itoa(fd)); err != nil {
		return err
	}
	defer os.Unsetenv(platform.TunFdKey)
	cfg, err := core.LoadConfig("json", bytes.NewReader(config))
	if err != nil {
		return err
	}
	engine, err := core.New(cfg)
	if err != nil {
		return err
	}
	if strict {
		addr, err := netip.ParseAddrPort(endpoint)
		if err != nil || addr.Port() == 0 || addr.Addr().Zone() != "" {
			engine.Close()
			return denied
		}
		allowed.Store(&addr)
	} else {
		allowed.Store(nil)
	}
	if err = engine.Start(); err != nil {
		allowed.Store(&netip.AddrPort{})
		engine.Close()
		return err
	}
	instance = engine
	return nil
}

// Reject file configuration, arbitrary listeners, host routing and direct
// outbounds even if an incompatible host sends an old configuration.
func validate(config []byte, strict bool) error {
	var root map[string]json.RawMessage
	if err := json.Unmarshal(config, &root); err != nil {
		return err
	}
	for key := range root {
		switch key {
		case "inbounds", "outbounds", "dns", "routing", "fakedns", "stats", "policy":
		default:
			return denied
		}
	}
	var input []struct {
		Protocol string
		Settings map[string]json.RawMessage
	}
	if json.Unmarshal(root["inbounds"], &input) != nil || len(input) != 1 || input[0].Protocol != "tun" {
		return denied
	}
	for key := range input[0].Settings {
		if key != "name" && key != "mtu" {
			return denied
		}
	}
	var outputs []struct{ Protocol, Tag string }
	if json.Unmarshal(root["outbounds"], &outputs) != nil || len(outputs) == 0 || outputs[0].Tag != "proxy" {
		return denied
	}
	for _, o := range outputs {
		switch o.Protocol {
		case "freedom":
			if strict || o.Tag != "direct" {
				return denied
			}
		case "dns":
			if o.Tag != "dns-out" {
				return denied
			}
		case "blackhole":
			if o.Tag != "block" && o.Tag != "direct" {
				return denied
			}
		case "vless", "vmess", "shadowsocks", "trojan", "hysteria", "wireguard", "socks", "http":
			if o.Tag != "proxy" && o.Tag != "chain-via" {
				return denied
			}
		default:
			return denied
		}
	}
	return nil
}

func counter(direction string) int64 {
	mu.Lock()
	defer mu.Unlock()
	if instance == nil {
		return 0
	}
	manager, ok := instance.GetFeature(stats.ManagerType()).(stats.Manager)
	if !ok {
		return 0
	}
	c := manager.GetCounter("outbound>>>proxy>>>traffic>>>" + direction)
	if c == nil {
		return 0
	}
	return c.Value()
}

func noRedirect(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }

func probe(timeout time.Duration) bool {
	mu.Lock()
	engine := instance
	mu.Unlock()
	if engine == nil {
		return false
	}
	// Reserve part of the deadline for a second HTTPS origin. A blocked or
	// unavailable check service alone must not trigger server switching.
	deadline := time.Now().Add(timeout)
	if checkHTTPS(engine, "https://connectivitycheck.gstatic.com/generate_204", 204, timeout/2) {
		return true
	}
	return checkHTTPS(engine, "https://www.apple.com/library/test/success.html", 200, time.Until(deadline))
}

func checkHTTPS(engine *core.Instance, url string, expected int, timeout time.Duration) bool {
	if timeout <= 0 {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	transport := &http.Transport{DisableKeepAlives: true, DialContext: func(_ context.Context, _, address string) (net.Conn, error) {
		dest, err := xnet.ParseDestination("tcp:" + address)
		if err != nil {
			return nil, err
		}
		return core.Dial(session.SetForcedOutboundTagToContext(ctx, "proxy"), engine, dest)
	}}
	defer transport.CloseIdleConnections()
	client := http.Client{Transport: transport, Timeout: timeout, CheckRedirect: noRedirect}
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return false
	}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode == expected
}

// Bootstrap is performed by the provider while the packet flow is parked.
// Numeric HTTPS endpoints avoid a recursive lookup through the empty tunnel.
func resolve(host, resolver string) string {
	ip, err := netip.ParseAddr(resolver)
	if err != nil || ip.Zone() != "" || len(host) > 253 {
		return ""
	}
	if _, ok := dns.IsDomainName(host); !ok {
		return ""
	}
	client := http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: noRedirect}
	for _, kind := range []uint16{dns.TypeA, dns.TypeAAAA} {
		query := new(dns.Msg).SetQuestion(dns.Fqdn(host), kind)
		body, err := query.Pack()
		if err != nil {
			return ""
		}
		req, err := http.NewRequest("POST", "https://"+net.JoinHostPort(ip.String(), "443")+"/dns-query", bytes.NewReader(body))
		if err != nil {
			return ""
		}
		req.Header.Set("Accept", "application/dns-message")
		req.Header.Set("Content-Type", "application/dns-message")
		resp, err := client.Do(req)
		if err != nil {
			return ""
		}
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 65536))
		resp.Body.Close()
		var msg dns.Msg
		if err != nil || resp.StatusCode != 200 || msg.Unpack(raw) != nil || !msg.Response || msg.Truncated || msg.Id != query.Id || msg.Rcode != dns.RcodeSuccess || len(msg.Question) != 1 || msg.Question[0] != query.Question[0] {
			return ""
		}
		for _, rr := range msg.Answer {
			switch v := rr.(type) {
			case *dns.A:
				if kind == dns.TypeA {
					return v.A.String()
				}
			case *dns.AAAA:
				if kind == dns.TypeAAAA {
					return v.AAAA.String()
				}
			}
		}
	}
	return ""
}

func main() {}
