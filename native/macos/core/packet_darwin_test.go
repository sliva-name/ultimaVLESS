package main

import (
	"syscall"
	"testing"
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
