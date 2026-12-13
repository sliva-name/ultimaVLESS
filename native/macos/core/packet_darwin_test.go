package main

import (
	"io"
	"net"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The same FD path as the extension, without installing routes or a profile.
func TestPacketPairRestart(t *testing.T) {
	for i := 0; i < 2; i++ {
		pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_DGRAM, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := start(pair[0], t.TempDir(), []byte(sample), "192.0.2.1:443", true); err != nil {
			t.Fatal(err)
		}
		syscall.Close(pair[0])
		stop()
		syscall.Close(pair[1])
	}
}

// Inject a Darwin-framed UDP datagram. The TLS ClientHello must arrive at
// the pinned loopback server without installing a utun or changing routes.
func TestPacketReachesPinnedServer(t *testing.T) {
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	config := strings.NewReplacer("192.0.2.1", "127.0.0.1", `"port":443`, `"port":`+port).Replace(sample)
	pair, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_DGRAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Close(pair[1])
	err = start(pair[0], t.TempDir(), []byte(config), listener.Addr().String(), true)
	syscall.Close(pair[0])
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	frame := []byte{
		0, 0, 0, syscall.AF_INET,
		0x45, 0, 0, 32, 0, 1, 0, 0, 64, 17, 0xa4, 0x7a,
		172, 19, 0, 1, 198, 51, 100, 10,
		0xc0, 0, 0x13, 0x88, 0, 12, 0, 0, 1, 2, 3, 4,
	}
	if _, err := syscall.Write(pair[1], frame); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	listener.SetDeadline(deadline)
	conn, err := listener.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(deadline)
	var hello [6]byte
	if _, err = io.ReadFull(conn, hello[:]); err != nil || hello[0] != 22 || hello[5] != 1 {
		t.Fatalf("missing TLS ClientHello: %v", err)
	}
}
