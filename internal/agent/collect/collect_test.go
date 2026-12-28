package collect

import (
	"bytes"
	"fmt"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const statFixture = `cpu  1000 50 300 8000 200 10 20 70 0 0
cpu0 500 25 150 4000 100 5 10 35 0 0
intr 12345
btime 1790000000
processes 42
`

func TestParseCPU(t *testing.T) {
	c, err := parseCPU([]byte(statFixture))
	if err != nil {
		t.Fatal(err)
	}
	want := CPUTimes{1000, 50, 300, 8000, 200, 10, 20, 70}
	if c != want {
		t.Fatalf("got %+v", c)
	}
	if _, err := parseCPU([]byte("intr 1\n")); err == nil {
		t.Fatal("accepted bad input")
	}
	if _, err := parseCPU([]byte("cpu 1 2 3\n")); err == nil {
		t.Fatal("accepted short line")
	}
}

func TestCPUUsage(t *testing.T) {
	prev := CPUTimes{User: 1000, System: 300, Idle: 8000, IOWait: 200, SoftIRQ: 50, Steal: 100}
	// +100 total: 25 user, 10 system, 50 idle, 5 iowait, 5 softirq, 5 steal.
	cur := CPUTimes{User: 1025, System: 310, Idle: 8050, IOWait: 205, SoftIRQ: 55, Steal: 105}
	p, ok := CPUUsage(prev, cur)
	if !ok {
		t.Fatal("not ok")
	}
	if math.Abs(p.Usage-45) > 1e-9 || math.Abs(p.Steal-5) > 1e-9 || math.Abs(p.SoftIRQ-5) > 1e-9 {
		t.Fatalf("got %+v", p)
	}
	if _, ok := CPUUsage(cur, cur); ok {
		t.Fatal("ok with no elapsed time")
	}
	if _, ok := CPUUsage(cur, prev); ok {
		t.Fatal("ok with counters going backwards")
	}
}

const meminfoFixture = `MemTotal:        2000000 kB
MemFree:          300000 kB
MemAvailable:     800000 kB
Buffers:           10000 kB
SwapTotal:       1000000 kB
SwapFree:         750000 kB
HugePages_Total:       0
`

func TestParseMem(t *testing.T) {
	m, err := parseMem([]byte(meminfoFixture))
	if err != nil {
		t.Fatal(err)
	}
	want := Mem{Total: 2000000 * 1024, Used: 1200000 * 1024, SwapTotal: 1000000 * 1024, SwapUsed: 250000 * 1024}
	if m != want {
		t.Fatalf("got %+v", m)
	}
	if _, err := parseMem([]byte("MemTotal: 1 kB\n")); err == nil {
		t.Fatal("accepted missing MemAvailable")
	}
}

const netDevFixture = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:   12345      10    0    0    0     0          0         0    12345      10    0    0    0     0       0          0
  eth0:98765432101 123456    0    0    0     0          0         0 12345678901   65432    0    0    0     0       0          0
docker0:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0
`

func TestParseNetDev(t *testing.T) {
	m, err := parseNetDev([]byte(netDevFixture))
	if err != nil {
		t.Fatal(err)
	}
	if len(m) != 3 {
		t.Fatalf("got %d ifaces: %v", len(m), m)
	}
	if m["eth0"] != (NetCounter{RX: 98765432101, TX: 12345678901, RXPkts: 123456, TXPkts: 65432}) {
		t.Fatalf("eth0 = %+v", m["eth0"])
	}
	if m["lo"] != (NetCounter{RX: 12345, TX: 12345, RXPkts: 10, TXPkts: 10}) {
		t.Fatalf("lo = %+v", m["lo"])
	}
}

func fixtureFS(t *testing.T) FS {
	t.Helper()
	root := t.TempDir()
	fs := FS{Proc: filepath.Join(root, "proc"), Sys: filepath.Join(root, "sys"), Etc: filepath.Join(root, "etc")}
	write := func(path, content string) {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(fs.Proc, "stat"), statFixture)
	write(filepath.Join(fs.Proc, "meminfo"), meminfoFixture)
	write(filepath.Join(fs.Proc, "loadavg"), "0.50 0.25 0.10 1/234 5678\n")
	write(filepath.Join(fs.Proc, "uptime"), "12345.67 45678.90\n")
	write(filepath.Join(fs.Proc, "net", "dev"), netDevFixture)
	write(filepath.Join(fs.Proc, "net", "sockstat"), "sockets: used 418\nTCP: inuse 27 orphan 0 tw 5 alloc 58 mem 0\n"+
		"UDP: inuse 8 mem 1023\nUDPLITE: inuse 0\nRAW: inuse 0\nFRAG: inuse 0 memory 0\n")
	write(filepath.Join(fs.Proc, "net", "sockstat6"), "TCP6: inuse 3\nUDP6: inuse 1\nUDPLITE6: inuse 0\nRAW6: inuse 0\nFRAG6: inuse 0 memory 0\n")
	write(filepath.Join(fs.Proc, "sys", "kernel", "random", "boot_id"), "3f2a1c9e-0000-4000-8000-000000000001\n")
	write(filepath.Join(fs.Proc, "sys", "kernel", "osrelease"), "6.1.0-test\n")
	write(filepath.Join(fs.Etc, "os-release"), "NAME=\"Debian GNU/Linux\"\nPRETTY_NAME=\"Debian GNU/Linux 12 (bookworm)\"\n")

	// Physical NICs have a device link; virtual ones don't.
	net := filepath.Join(fs.Sys, "class", "net")
	for _, n := range []string{"eth0", "ens4", "lo", "docker0", "wg0", "veth123"} {
		if err := os.MkdirAll(filepath.Join(net, n), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, n := range []string{"eth0", "ens4", "veth123"} {
		write(filepath.Join(net, n, "device", "uevent"), "")
	}
	return fs
}

func TestFixtureReads(t *testing.T) {
	fs := fixtureFS(t)

	if l, err := fs.Load(); err != nil || l != (Load{0.5, 0.25, 0.1, 234}) {
		t.Fatalf("load = %+v, %v", l, err)
	}
	if k, err := fs.Sockets(); err != nil || k != (Sockets{TCP: 30, UDP: 9, TCPTimeWait: 5}) {
		t.Fatalf("sockets = %+v, %v", k, err)
	}
	// IPv6 disabled: no sockstat6.
	os.Remove(filepath.Join(fs.Proc, "net", "sockstat6"))
	if k, err := fs.Sockets(); err != nil || k != (Sockets{TCP: 27, UDP: 8, TCPTimeWait: 5}) {
		t.Fatalf("sockets without IPv6 = %+v, %v", k, err)
	}
	os.WriteFile(filepath.Join(fs.Proc, "net", "sockstat"), []byte("sockets: used 1\n"), 0o644)
	if _, err := fs.Sockets(); err == nil {
		t.Fatal("truncated sockstat accepted")
	}
	if bt, err := fs.bootTime(); err != nil || !bt.Equal(time.Unix(1790000000, 0)) {
		t.Fatalf("boot time = %v, %v", bt, err)
	}
	if id, err := fs.BootID(); err != nil || id != "3f2a1c9e-0000-4000-8000-000000000001" {
		t.Fatalf("boot id = %q, %v", id, err)
	}
	if up, err := fs.uptime(); err != nil || up != 12345 {
		t.Fatalf("uptime = %v, %v", up, err)
	}
	// Two physical NICs (eth0, ens4) and no route table: cannot choose yet.
	if ifaces, why := fs.detect(); len(ifaces) != 0 || why == "" {
		t.Fatalf("ifaces = %v, %q", ifaces, why)
	}
	si := fs.SysInfo()
	if si.OS != "Debian GNU/Linux 12 (bookworm)" || si.Kernel != "6.1.0-test" || si.Cores < 1 {
		t.Fatalf("sysinfo = %+v", si)
	}
}

func TestDetectInterfacesNone(t *testing.T) {
	fs := FS{Sys: t.TempDir(), Proc: t.TempDir()}
	os.MkdirAll(filepath.Join(fs.Sys, "class", "net", "lo"), 0o755)
	if got, why := fs.detect(); len(got) != 0 || why == "" {
		t.Fatalf("got %v, %q with no physical NIC", got, why)
	}
}

// Of several physical NICs only those with a default route are counted; one
// physical NIC is counted whatever the routes say.
func TestDetectInterfacesMultiNIC(t *testing.T) {
	const hdr = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"
	v4 := func(iface string) string { return iface + "\t00000000\t0100A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n" }
	v6 := func(iface string) string {
		return "00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000400 00000001 00000000 00000003     " + iface + "\n"
	}
	lan := "eth1\t0014A8C0\t00000000\t0001\t0\t0\t0\t00FCFFFF\t0\t0\t0\n"
	for name, c := range map[string]struct {
		phys          []string
		route, route6 string
		want          string
		noRoute       bool
	}{
		"public eth0, private eth1":      {phys: []string{"eth0", "eth1"}, route: hdr + v4("eth0") + lan, route6: v6("eth0"), want: "eth0"},
		"IPv4 on eth0, IPv6 on eth1":     {phys: []string{"eth0", "eth1"}, route: hdr + v4("eth0"), route6: v6("eth1"), want: "eth0,eth1"},
		"two uplinks":                    {phys: []string{"eth0", "eth1", "eth2"}, route: hdr + v4("eth0") + v4("eth2"), want: "eth0,eth2"},
		"default route through a tunnel": {phys: []string{"eth0", "eth1"}, route: hdr + v4("wg0") + lan, want: "eth0,eth1"},
		"no default route":               {phys: []string{"eth0", "eth1"}, route: hdr + lan, noRoute: true},
		"no route table":                 {phys: []string{"eth0", "eth1"}, noRoute: true},
		"one NIC, tunnel default":        {phys: []string{"eth0"}, route: hdr + v4("wg0"), want: "eth0"},
		"one NIC, no default route":      {phys: []string{"eth0"}, route: hdr, want: "eth0"},
	} {
		fs := FS{Sys: t.TempDir(), Proc: t.TempDir()}
		for _, n := range append([]string{"lo", "wg0"}, c.phys...) {
			os.MkdirAll(filepath.Join(fs.Sys, "class", "net", n), 0o755)
		}
		for _, n := range c.phys {
			os.MkdirAll(filepath.Join(fs.Sys, "class", "net", n, "device"), 0o755)
		}
		os.MkdirAll(filepath.Join(fs.Proc, "net"), 0o755)
		if c.route != "" {
			os.WriteFile(filepath.Join(fs.Proc, "net", "route"), []byte(c.route), 0o644)
		}
		if c.route6 != "" {
			os.WriteFile(filepath.Join(fs.Proc, "net", "ipv6_route"), []byte(c.route6), 0o644)
		}
		got, why := fs.detect()
		if c.noRoute {
			if len(got) != 0 || !strings.Contains(why, "no default route") {
				t.Errorf("%s: got %v, %q; want none for lack of a default route", name, got, why)
			}
			continue
		}
		if why != "" || strings.Join(got, ",") != c.want {
			t.Errorf("%s: got %v, %q; want %q", name, got, why, c.want)
		}
	}
}

// Containers have no device behind their NIC: the default route's interface
// is counted instead.
func TestDetectInterfacesContainer(t *testing.T) {
	const hdr = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"
	for name, c := range map[string]struct {
		route, route6 string
		want          string
	}{
		"OpenVZ venet0": {
			route: hdr + "venet0\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0\n",
			want:  "venet0",
		},
		"LXC eth0, with a LAN route": {
			route: hdr + "eth0\t0000A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n" +
				"eth0\t00000000\t0100A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n",
			want: "eth0",
		},
		"IPv6 only": {
			route: hdr,
			route6: "00000000000000000000000000000000 00 00000000000000000000000000000000 00 fe800000000000000000000000000001 00000400 00000001 00000000 00000003     eth1\n" +
				"00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 ffffffff 00000001 00000000 00200200       lo\n" +
				"fe800000000000000000000000000000 40 00000000000000000000000000000000 00 00000000000000000000000000000000 00000100 00000001 00000000 00000001     eth2\n",
			want: "eth1",
		},
		"both families, two interfaces": {
			route:  hdr + "venet0\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0\n",
			route6: "00000000000000000000000000000000 00 00000000000000000000000000000000 00 00000000000000000000000000000000 00000400 00000001 00000000 00000001     eth0\n",
			want:   "eth0,venet0",
		},
		"default route that is down": {
			route: hdr + "eth0\t00000000\t0100A8C0\t0002\t0\t0\t0\t00000000\t0\t0\t0\n",
			want:  "",
		},
		"no default route": {route: hdr, want: ""},
	} {
		fs := FS{Sys: t.TempDir(), Proc: t.TempDir()}
		for _, n := range []string{"lo", "venet0", "eth0", "eth1"} { // none has a device link
			os.MkdirAll(filepath.Join(fs.Sys, "class", "net", n), 0o755)
		}
		os.MkdirAll(filepath.Join(fs.Proc, "net"), 0o755)
		os.WriteFile(filepath.Join(fs.Proc, "net", "route"), []byte(c.route), 0o644)
		if c.route6 != "" {
			os.WriteFile(filepath.Join(fs.Proc, "net", "ipv6_route"), []byte(c.route6), 0o644)
		}
		got, why := fs.detect()
		if strings.Join(got, ",") != c.want || (why == "") != (c.want != "") {
			t.Errorf("%s: got %v, %q; want %q", name, got, why, c.want)
		}
	}
}

// A machine with a real NIC never consults the routes.
func TestDetectInterfacesPrefersPhysical(t *testing.T) {
	fs := FS{Sys: t.TempDir(), Proc: t.TempDir()}
	os.MkdirAll(filepath.Join(fs.Sys, "class", "net", "ens3", "device"), 0o755)
	os.MkdirAll(filepath.Join(fs.Sys, "class", "net", "tun0"), 0o755)
	os.MkdirAll(filepath.Join(fs.Proc, "net"), 0o755)
	os.WriteFile(filepath.Join(fs.Proc, "net", "route"), []byte("tun0\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0\n"), 0o644)
	got, why := fs.detect()
	if why != "" || strings.Join(got, ",") != "ens3" {
		t.Fatalf("got %v, %q", got, why)
	}
}

func TestDiskUsageRoot(t *testing.T) {
	d, err := Host.Disk("/")
	if err != nil {
		t.Fatal(err)
	}
	if d.Total == 0 || d.Used > d.Total || d.Avail > d.Total {
		t.Fatalf("implausible: %+v", d)
	}
	if _, err := Host.Disk("/definitely/not/here"); err == nil {
		t.Fatal("expected error")
	}
	// Root is where tests keep their mount points.
	dir := t.TempDir()
	if d, err := (FS{Root: dir}).Disk("/"); err != nil || d.Mount != "/" || d.Total == 0 {
		t.Fatalf("under Root: %+v, %v", d, err)
	}
}

func TestHostReads(t *testing.T) {
	// Smoke test against the real /proc on the build machine.
	if _, err := Host.CPUTimes(); err != nil {
		t.Fatal(err)
	}
	if _, err := Host.Mem(); err != nil {
		t.Fatal(err)
	}
	if _, err := Host.NetCounters(); err != nil {
		t.Fatal(err)
	}
	if _, err := Host.BootID(); err != nil {
		t.Fatal(err)
	}
	if k, err := Host.Sockets(); err != nil || k.TCP+k.UDP == 0 {
		t.Fatalf("sockets = %+v, %v", k, err)
	}
	if _, err := Host.ListenPorts(5); err != nil {
		t.Fatal(err)
	}
	if l, err := Host.Load(); err != nil || l.Threads == 0 {
		t.Fatalf("load = %+v, %v", l, err)
	}
}

// In an LXC container btime is the host's boot and the uptime the
// container's: the uptime wins, btime is the fallback.
func TestSystemStart(t *testing.T) {
	fs := FS{Proc: t.TempDir()}
	now := time.Unix(1800000000, 500)
	if _, err := fs.SystemStart(now); err == nil {
		t.Fatal("start time without /proc/uptime and /proc/stat")
	}
	os.WriteFile(filepath.Join(fs.Proc, "stat"), []byte("cpu  1 2 3 4 5 6 7 8 9 10\nbtime 1700000000\n"), 0o644)
	if st, err := fs.SystemStart(now); err != nil || !st.Equal(time.Unix(1700000000, 0)) {
		t.Fatalf("from btime = %v, %v", st, err)
	}
	os.WriteFile(filepath.Join(fs.Proc, "uptime"), []byte("728.25 728.25\n"), 0o644)
	if st, err := fs.SystemStart(now); err != nil || !st.Equal(time.Unix(1800000000-728, 0)) {
		t.Fatalf("from uptime = %v, %v", st, err)
	}
}

// A machine with a public and a private NIC: while there is no default
// route the private one must never be selected, because a newly selected
// interface is counted since boot.
func TestSelectorWaitsForDefaultRoute(t *testing.T) {
	fs := FS{Sys: t.TempDir(), Proc: t.TempDir()}
	for _, n := range []string{"eth0", "eth1"} {
		os.MkdirAll(filepath.Join(fs.Sys, "class", "net", n, "device"), 0o755)
	}
	os.MkdirAll(filepath.Join(fs.Proc, "net"), 0o755)
	route := filepath.Join(fs.Proc, "net", "route")
	const hdr = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"
	up := func(on bool) {
		s := hdr
		if on {
			s += "eth0\t00000000\t0100A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\n"
		}
		os.WriteFile(route, []byte(s), 0o644)
	}
	var logs bytes.Buffer
	sel := NewSelector(fs, nil, slog.New(slog.NewTextHandler(&logs, nil)))
	now := time.Now()
	step := func(d time.Duration, want ...string) {
		t.Helper()
		now = now.Add(d)
		if got := sel.Interfaces(now); !slices.Equal(got, want) {
			t.Fatalf("interfaces = %v, want %v", got, want)
		}
	}

	up(false)
	step(0)                // boot, network not up: nothing yet
	step(10 * time.Second) // still nothing, and it looked again
	if n := strings.Count(logs.String(), "not counted yet"); n != 1 {
		t.Fatalf("%d warnings while waiting, want 1:\n%s", n, &logs)
	}
	up(true)
	step(10*time.Second, "eth0") // picked up at the next sample, not a minute later
	up(false)
	step(2*time.Minute, "eth0") // the route goes away: keep the choice
	up(true)
	step(2*time.Minute, "eth0")

	// Interfaces from the config are taken as given.
	if got := NewSelector(fs, []string{"eth1"}, slog.Default()).Interfaces(now); !slices.Equal(got, []string{"eth1"}) {
		t.Fatalf("fixed = %v", got)
	}
}

func TestSampler(t *testing.T) {
	fs := fixtureFS(t)
	stat, dev := filepath.Join(fs.Proc, "stat"), filepath.Join(fs.Proc, "net", "dev")
	cpu := func(user, idle int) {
		os.WriteFile(stat, []byte(fmt.Sprintf("cpu  %d 0 0 %d 0 0 0 0 0 0\n", user, idle)), 0o644)
	}
	net := func(rx, rxPkts int) {
		os.WriteFile(dev, []byte(fmt.Sprintf("Inter-|\n face |\n  eth0: %d %d 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n", rx, rxPkts)), 0o644)
	}
	cpu(100, 900)
	net(1000, 10)
	s := NewSampler(fs) // takes the baselines
	now := s.netAt

	cpu(150, 950)
	if p, ok, err := s.CPU(); err != nil || !ok || p.Usage != 50 {
		t.Fatalf("cpu = %+v, %v, %v", p, ok, err)
	}
	net(3000, 30)
	counters, rates, err := s.Net(now.Add(10 * time.Second))
	if err != nil || counters["eth0"].RX != 3000 || rates["eth0"] != (NetRate{RX: 200, RXPkts: 2}) {
		t.Fatalf("net = %+v, %+v, %v", counters, rates, err)
	}
	// A counter that restarted has no rate for that sample.
	net(500, 5)
	if _, rates, _ := s.Net(now.Add(20 * time.Second)); len(rates) != 0 {
		t.Fatalf("rates after a counter restart: %+v", rates)
	}
	// After a failed read the next one is a baseline again.
	os.Remove(stat)
	if _, ok, err := s.CPU(); ok || err == nil {
		t.Fatal("cpu read without /proc/stat")
	}
	cpu(200, 1000)
	if _, ok, err := s.CPU(); ok || err != nil {
		t.Fatalf("first read after a failure: ok=%v, %v", ok, err)
	}
}

const tcpHeader = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"

// tcpLine is a /proc/net/tcp line as far as the state; the kernel's go on.
func tcpLine(local, remote, state string) string {
	return "   0: " + local + " " + remote + " " + state + " 00000000:00000000 00:00000000 00000000     0        0 1 1 0 100 0 0 10 0\n"
}

func TestListenPorts(t *testing.T) {
	fs := fixtureFS(t)
	const any6 = "00000000000000000000000000000000"
	const peer6 = "0000000000000000FFFF00000A000001"
	v4 := tcpHeader +
		tcpLine("00000000:0016", "00000000:0000", "0A") + // :22
		tcpLine("0100007F:1F90", "00000000:0000", "0A") + // 127.0.0.1:8080, no connections
		tcpLine("00000000:01BB", "00000000:0000", "0A") + // :443
		tcpLine("0A000001:0016", "0A000002:C001", "01") +
		tcpLine("0A000001:01BB", "0A000002:C002", "01") +
		tcpLine("0A000001:01BB", "0A000003:C003", "01") +
		tcpLine("0A000001:01BB", "0A000004:C004", "06") + // TIME_WAIT: over
		tcpLine("0A000001:01BB", "0A000005:C005", "03") + // SYN_RECV: not yet
		tcpLine("0A000001:D431", "0A000009:01BB", "01") // outgoing, from a port nothing listens on
	v6 := tcpHeader +
		tcpLine(any6+":01BB", any6+":0000", "0A") + // the same :443, dual stack
		tcpLine(any6+":0050", any6+":0000", "0A") + // :80
		tcpLine(peer6+":01BB", peer6+":C006", "01") +
		tcpLine(peer6+":0050", peer6+":C007", "01")
	os.WriteFile(filepath.Join(fs.Proc, "net", "tcp"), []byte(v4), 0o644)
	os.WriteFile(filepath.Join(fs.Proc, "net", "tcp6"), []byte(v6), 0o644)

	got, err := fs.ListenPorts(5)
	want := []ListenPort{{443, 3}, {22, 1}, {80, 1}, {8080, 0}}
	if err != nil || !slices.Equal(got, want) {
		t.Fatalf("ports = %+v, %v; want %+v", got, err, want)
	}
	if got, _ := fs.ListenPorts(2); !slices.Equal(got, want[:2]) {
		t.Fatalf("top 2 = %+v", got)
	}
	// IPv6 disabled: no tcp6.
	os.Remove(filepath.Join(fs.Proc, "net", "tcp6"))
	if got, err := fs.ListenPorts(5); err != nil || !slices.Equal(got, []ListenPort{{443, 2}, {22, 1}, {8080, 0}}) {
		t.Fatalf("ports without IPv6 = %+v, %v", got, err)
	}
	os.Remove(filepath.Join(fs.Proc, "net", "tcp"))
	if _, err := fs.ListenPorts(5); err == nil {
		t.Fatal("no /proc/net/tcp, no error")
	}
}
