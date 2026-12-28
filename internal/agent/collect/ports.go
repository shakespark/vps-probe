package collect

import (
	"bufio"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// ListenPort is a TCP port something listens on and the established
// connections to it, IPv4 and IPv6 together.
type ListenPort struct {
	Port  uint16
	Conns uint32
}

// TCP states as /proc/net/tcp prints them.
const (
	tcpEstablished = 0x01
	tcpListen      = 0x0A
)

// ListenPorts returns the n listening TCP ports with the most established
// connections, busiest first; a port nobody is connected to counts 0. A
// connection belongs to the port it was accepted on: its local port. The
// files list every socket in the agent's network namespace whoever owns
// it, which is why no root is needed; whose port it is they don't say.
// tcp6 is missing when IPv6 is disabled.
func (f FS) ListenPorts(n int) ([]ListenPort, error) {
	listen := map[uint16]bool{}
	conns := map[uint16]uint32{}
	if err := f.tcpSockets("tcp", listen, conns); err != nil {
		return nil, err
	}
	if err := f.tcpSockets("tcp6", listen, conns); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	out := make([]ListenPort, 0, len(listen))
	for p := range listen {
		out = append(out, ListenPort{Port: p, Conns: conns[p]})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Conns != out[j].Conns {
			return out[i].Conns > out[j].Conns
		}
		return out[i].Port < out[j].Port
	})
	if len(out) > n {
		out = out[:n]
	}
	return out, nil
}

// tcpSockets reads /proc/net/<name>, a line per socket:
//
//	sl  local_address rem_address   st ...
//	 0: 00000000:0016 00000000:0000 0A ...
//
// It is read line by line: a busy machine has tens of thousands of them.
func (f FS) tcpSockets(name string, listen map[uint16]bool, conns map[uint16]uint32) error {
	file, err := os.Open(filepath.Join(f.Proc, "net", name))
	if err != nil {
		return err
	}
	defer file.Close()
	sc := bufio.NewScanner(file)
	sc.Scan() // header
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 4 {
			continue
		}
		i := strings.LastIndexByte(fields[1], ':')
		if i < 0 {
			continue
		}
		port, err1 := strconv.ParseUint(fields[1][i+1:], 16, 16)
		state, err2 := strconv.ParseUint(fields[3], 16, 8)
		if err1 != nil || err2 != nil {
			continue
		}
		switch state {
		case tcpListen:
			listen[uint16(port)] = true
		case tcpEstablished:
			conns[uint16(port)]++
		}
	}
	return sc.Err()
}
