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
	"reflect"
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
	_ "github.com/xtls/xray-core/main/distro/all"
	_ "github.com/xtls/xray-core/proxy/tun"
	"github.com/xtls/xray-core/transport/internet"
)

// The provider serializes all mutations. Probes may finish asynchronously.
var (
	mu sync.Mutex
	// A generation owns both active health probes and parked DNS lookups.
	generation               uint64
	lifetime, cancelLifetime = context.WithCancel(context.Background())
	inFlight                 sync.WaitGroup
	dialMu                   sync.RWMutex
	reserved, placeholder    = -1, -1
	instance                 *core.Instance
	allowed                  atomic.Pointer[netip.AddrPort]
	denied                   = errors.New("outside the VPN endpoint")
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

// Xray reads its inherited descriptor number from the environment, then
// duplicates it. Reserve that number once before starting NetworkExtension.
// Between starts it points to /dev/null, never to the previous transport.
func prepare(assets string) error {
	if reserved >= 0 {
		return nil
	}
	fd, err := syscall.Open(os.DevNull, syscall.O_RDONLY, 0)
	if err != nil {
		return err
	}
	slot, err := syscall.Dup(fd)
	if err != nil {
		syscall.Close(fd)
		return err
	}
	if err = os.Setenv(platform.AssetLocation, assets); err == nil {
		err = os.Setenv(platform.TunFdKey, strconv.Itoa(slot))
	}
	if err != nil {
		syscall.Close(slot)
		syscall.Close(fd)
		return err
	}
	placeholder, reserved = fd, slot
	return nil
}

func rotateLifetime() {
	cancelLifetime()
	inFlight.Wait()
	// net/http may still be unwinding a dial after Do returned.
	dialMu.Lock()
	dialMu.Unlock()
	generation++
	lifetime, cancelLifetime = context.WithCancel(context.Background())
}

func stop() {
	mu.Lock()
	defer mu.Unlock()
	allowed.Store(&netip.AddrPort{})
	rotateLifetime()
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
	if err := validatePeers(config, endpoint, strict); err != nil {
		return err
	}
	if err := prepare(assets); err != nil {
		return err
	}
	rotateLifetime()
	if err := syscall.Dup2(fd, reserved); err != nil {
		return err
	}
	defer syscall.Dup2(placeholder, reserved)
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
	var routing struct {
		Script json.RawMessage
		Rules  []struct{ Webhook json.RawMessage }
	}
	if raw := root["routing"]; raw != nil {
		if json.Unmarshal(raw, &routing) != nil || routing.Script != nil {
			return denied
		}
		for _, rule := range routing.Rules {
			if rule.Webhook != nil {
				return denied
			}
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
	for index, o := range outputs {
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
			if o.Tag == "proxy-udp" && (o.Protocol == "vless" || o.Protocol == "vmess") && sameUDPProxy(root["outbounds"], index) {
				continue
			}
			if o.Tag != "proxy" && o.Tag != "chain-via" {
				return denied
			}
		default:
			return denied
		}
	}
	return nil
}

// The UDP path is a copy of the active proxy with the shared pool removed.
// A new tag must never authorize a different server or dialer in strict mode.
func sameUDPProxy(raw json.RawMessage, index int) bool {
	var outputs []map[string]any
	if json.Unmarshal(raw, &outputs) != nil {
		return false
	}
	main, udp := outputs[0], outputs[index]
	settings, ok := main["settings"].(map[string]any)
	if !ok || settings["multiplex"] == nil {
		return false
	}
	delete(settings, "multiplex")
	delete(main, "tag")
	delete(udp, "tag")
	return reflect.DeepEqual(main, udp)
}

// The WireGuard bind uses one socket for all peers. Its controller only
// authorizes the socket's first destination.
func validatePeers(config []byte, endpoint string, strict bool) error {
	if !strict {
		return nil
	}
	var root struct {
		Outbounds []struct {
			Protocol, Tag string
			Settings      struct{ Peers []struct{ Endpoint string } }
		}
	}
	if json.Unmarshal(config, &root) != nil {
		return denied
	}
	for _, out := range root.Outbounds {
		if out.Protocol != "wireguard" {
			continue
		}
		if out.Tag != "proxy" || len(out.Settings.Peers) != 1 {
			return denied
		}
		addr, err := netip.ParseAddrPort(out.Settings.Peers[0].Endpoint)
		want, parseErr := netip.ParseAddrPort(endpoint)
		if err != nil || parseErr != nil || addr != want {
			return denied
		}
	}
	return nil
}

func counter(direction string) int64 {
	mu.Lock()
	defer mu.Unlock()
	if instance == nil || instance.Stats == nil {
		return 0
	}
	var total int64
	for _, tag := range []string{"proxy", "proxy-udp"} {
		if c := instance.Stats.GetCounter("outbound>>>" + tag + ">>>traffic>>>" + direction); c != nil {
			total += c.Value()
		}
	}
	return total
}

func noRedirect(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }

func currentGeneration() uint64 {
	mu.Lock()
	defer mu.Unlock()
	return generation
}

func probe(id uint64, timeout time.Duration) bool {
	mu.Lock()
	if instance == nil || generation != id {
		mu.Unlock()
		return false
	}
	engine, ctx := instance, lifetime
	inFlight.Add(1)
	mu.Unlock()
	defer inFlight.Done()
	// Reserve part of the deadline for a second HTTPS origin. A blocked or
	// unavailable check service alone must not trigger server switching.
	deadline := time.Now().Add(timeout)
	if checkHTTPS(ctx, engine, "https://connectivitycheck.gstatic.com/generate_204", 204, timeout/2) {
		return true
	}
	return checkHTTPS(ctx, engine, "https://www.apple.com/library/test/success.html", 200, time.Until(deadline))
}

func checkHTTPS(parent context.Context, engine *core.Instance, url string, expected int, timeout time.Duration) bool {
	if timeout <= 0 || parent.Err() != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	transport := &http.Transport{DisableKeepAlives: true, DialContext: func(_ context.Context, _, address string) (net.Conn, error) {
		dialMu.RLock()
		defer dialMu.RUnlock()
		if err := ctx.Err(); err != nil {
			return nil, err
		}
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
func resolve(id uint64, host, resolver string) string {
	mu.Lock()
	if generation != id || instance != nil {
		mu.Unlock()
		return ""
	}
	ctx := lifetime
	inFlight.Add(1)
	mu.Unlock()
	defer inFlight.Done()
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
		req, err := http.NewRequestWithContext(ctx, "POST", "https://"+net.JoinHostPort(ip.String(), "443")+"/dns-query", bytes.NewReader(body))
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
