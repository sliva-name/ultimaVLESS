package main

// #include <stdlib.h>
import "C"

import (
	"time"
	"unsafe"
)

// No configuration, core errors or credentials cross the result channel.
//
//export UVPrepare
func UVPrepare(assets *C.char) C.int {
	if assets == nil || prepare(C.GoString(assets)) != nil {
		return 0
	}
	return 1
}

//export UVGeneration
func UVGeneration() C.ulonglong {
	return C.ulonglong(currentGeneration())
}

//export UVStart
func UVStart(fd C.int, assets *C.char, data unsafe.Pointer, length C.int, endpoint *C.char, strict C.int) (ok C.int) {
	defer func() {
		if recover() != nil {
			stop()
			ok = 0
		}
	}()
	if data == nil || assets == nil || endpoint == nil || length <= 0 || length > 512*1024 {
		return 0
	}
	if start(int(fd), C.GoString(assets), C.GoBytes(data, length), C.GoString(endpoint), strict != 0) != nil {
		return 0
	}
	return 1
}

//export UVStop
func UVStop() { stop() }

//export UVProbe
func UVProbe(id C.ulonglong, ms C.int) C.int {
	if ms < 100 || ms > 15000 {
		return 0
	}
	if probe(uint64(id), time.Duration(ms)*time.Millisecond) {
		return 1
	}
	return 0
}

//export UVCounter
func UVCounter(up C.int) C.longlong {
	if up != 0 {
		return C.longlong(counter("uplink"))
	}
	return C.longlong(counter("downlink"))
}

//export UVResolve
func UVResolve(id C.ulonglong, host, resolver *C.char) *C.char {
	if host == nil || resolver == nil {
		return nil
	}
	return C.CString(resolve(uint64(id), C.GoString(host), C.GoString(resolver)))
}
