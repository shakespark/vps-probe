package store

import (
	"database/sql"
	"fmt"
	"math"
	"net/netip"
	"time"

	pb "github.com/shakespark/vps-probe/internal/proto/probev1"
	"github.com/shakespark/vps-probe/internal/wire"
)

// liveSlack is how far a report's ts may be from its arrival for the report
// to count as live: sent just now by an agent whose clock agrees with the
// server's.
const liveSlack = int64(wire.OfflineAfter / time.Second)

// Write stores one (already validated) report in a single transaction.
// Every statement is idempotent, so duplicates and replays change nothing,
// and the pieces of a split report merge into the same rows however the
// agent divided them: a field a piece does not carry is left as it is.
// from is the packet's source address; it is recorded only when the report
// is the node's newest.
//
// Newest means the highest ts. An agent whose clock ran ahead and was then
// set back would lose to its own earlier reports until the clock caught up,
// and count as offline meanwhile. So a live report always shows the node is
// alive, and it is the newest against anything dated in the server's
// future: max_ts, the system description and traffic totals. The caller has dropped duplicates, so a replay only passes as
// live within liveSlack of the original, and only after a restart emptied
// the caller's memory of report ids. The source address still needs a
// higher ts, which no replay has.
func (s *Store) Write(node string, rep *pb.Report, from netip.Addr, arrival time.Time) error {
	rid, ok := s.nodeID(node)
	if !ok {
		return fmt.Errorf("store: unknown node %q", node)
	}
	tx, err := s.w.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	ts := rep.Ts
	skew := arrival.Unix() - ts
	live := skew >= -liveSlack && skew <= liveSlack
	// A stored ts above this was written by a clock that ran ahead.
	future := arrival.Unix() + liveSlack

	var maxTS sql.NullInt64
	if err := tx.QueryRow(`SELECT max_ts FROM node_status WHERE node = ?`, rid).Scan(&maxTS); err != nil && err != sql.ErrNoRows {
		return err
	}
	newer := !maxTS.Valid || ts > maxTS.Int64
	switch {
	case newer, live && maxTS.Int64 > future:
		_, err = tx.Exec(`INSERT INTO node_status(node, max_ts, fresh_at, skew) VALUES (?, ?, ?, ?)
			ON CONFLICT(node) DO UPDATE SET max_ts = excluded.max_ts, fresh_at = excluded.fresh_at, skew = excluded.skew`,
			rid, ts, arrival.Unix(), skew)
	case live:
		// Out of order by a retry: alive, but not the newest data.
		_, err = tx.Exec(`UPDATE node_status SET fresh_at = max(fresh_at, ?) WHERE node = ?`, arrival.Unix(), rid)
	}
	if err != nil {
		return err
	}
	if newer && from.IsValid() {
		ip := from.Unmap().String()
		if _, err := tx.Exec(`UPDATE node_status SET ip = ?, ip_since = ? WHERE node = ? AND ip IS NOT ?`,
			ip, arrival.Unix(), rid, ip); err != nil {
			return err
		}
	}
	if y := rep.Sys; y != nil {
		if _, err := tx.Exec(`UPDATE node_status SET sys_ts = ?, hostname = ?, os = ?, kernel = ?, arch = ?,
				cores = ?, boot_time = ?, agent_version = ?
			WHERE node = ? AND (sys_ts IS NULL OR sys_ts <= ? OR ? AND sys_ts > ?)`,
			ts, y.Hostname, y.Os, y.Kernel, y.Arch, y.Cores, y.BootTime, y.AgentVersion, rid, ts, live, future); err != nil {
			return err
		}
	}

	if rep.Cpu != nil || rep.Load != nil || rep.Mem != nil || rep.Sockets != nil {
		var cpu, steal, softirq, l1, l5, l15 sql.NullFloat64
		var mt, mu, st, su, tcp, udp, tw, threads sql.NullInt64
		if c := rep.Cpu; c != nil {
			cpu, steal, softirq = nf(c.Usage), nf(c.Steal), nf(c.Softirq)
		}
		if l := rep.Load; l != nil {
			l1, l5, l15, threads = nf(l.L1), nf(l.L5), nf(l.L15), ni(uint64(l.Threads))
		}
		if m := rep.Mem; m != nil {
			mt, mu, st, su = ni(m.Total), ni(m.Used), ni(m.SwapTotal), ni(m.SwapUsed)
		}
		if k := rep.Sockets; k != nil {
			tcp, udp, tw = ni(uint64(k.Tcp)), ni(uint64(k.Udp)), ni(uint64(k.TcpTw))
		}
		if _, err := tx.Exec(`INSERT INTO metrics_raw(node, ts, cpu, steal, softirq, load1, load5, load15,
				mem_total, mem_used, swap_total, swap_used, tcp, udp, tcp_tw, threads)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(node, ts) DO UPDATE SET
				cpu = COALESCE(excluded.cpu, cpu), steal = COALESCE(excluded.steal, steal),
				softirq = COALESCE(excluded.softirq, softirq),
				load1 = COALESCE(excluded.load1, load1), load5 = COALESCE(excluded.load5, load5),
				load15 = COALESCE(excluded.load15, load15),
				mem_total = COALESCE(excluded.mem_total, mem_total), mem_used = COALESCE(excluded.mem_used, mem_used),
				swap_total = COALESCE(excluded.swap_total, swap_total), swap_used = COALESCE(excluded.swap_used, swap_used),
				tcp = COALESCE(excluded.tcp, tcp), udp = COALESCE(excluded.udp, udp),
				tcp_tw = COALESCE(excluded.tcp_tw, tcp_tw), threads = COALESCE(excluded.threads, threads)`,
			rid, ts, cpu, steal, softirq, l1, l5, l15, mt, mu, st, su, tcp, udp, tw, threads); err != nil {
			return err
		}
	}

	for _, n := range rep.Net {
		if _, err := tx.Exec(`INSERT OR REPLACE INTO net_raw(node, iface, ts, rx, tx, rx_pps, tx_pps) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			rid, n.Iface, ts, float64(n.RxRate), float64(n.TxRate), float64(n.RxPps), float64(n.TxPps)); err != nil {
			return err
		}
	}
	for _, d := range rep.Disks {
		if _, err := tx.Exec(`INSERT OR REPLACE INTO disk_raw(node, mount, ts, total, used, avail, inode_pct)
			VALUES (?, ?, ?, ?, ?, ?, ?)`, rid, d.Mount, ts, int64(d.Total), int64(d.Used), int64(d.Avail), nf(d.InodePct)); err != nil {
			return err
		}
	}
	for _, p := range rep.Pings {
		var mn, avg, mx, jit sql.NullFloat64
		if p.Sent > p.Lost {
			mn, avg, mx, jit = nf(p.Min), nf(p.Avg), nf(p.Max), nf(p.Jitter)
		}
		if _, err := tx.Exec(`INSERT OR REPLACE INTO ping_raw(src, dst, ts, sent, lost, min, avg, max, jitter)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, rid, p.Target, ts, p.Sent, p.Lost, mn, avg, mx, jit); err != nil {
			return err
		}
	}

	day := time.Unix(ts, 0).In(s.loc).Format(time.DateOnly)
	for _, t := range rep.Traffic {
		if c := t.Cur; c != nil {
			if err := upsertPeriod(tx, rid, t.Iface, c, ts, live, future); err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT INTO traffic_daily(node, iface, day, start, rx, tx, ts) VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(node, start, iface, day) DO UPDATE SET rx = excluded.rx, tx = excluded.tx, ts = excluded.ts
				WHERE excluded.ts > traffic_daily.ts OR ? AND traffic_daily.ts > ?`,
				rid, t.Iface, day, c.Start, int64(c.Rx), int64(c.Tx), ts, live, future); err != nil {
				return err
			}
		}
		// An empty previous period is usually just "no data"; skipping it
		// also keeps an agent that lost its state file from zeroing the
		// last month's record.
		if p := t.Prev; p != nil && (p.Rx > 0 || p.Tx > 0) {
			if err := upsertPeriod(tx, rid, t.Iface, p, ts, live, future); err != nil {
				return err
			}
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if len(rep.Ports) > 0 {
		s.setPorts(rid, rep.Ports, ts, live, future)
	}
	return nil
}

// portList is a node's listening ports and the ts of the report they came in.
type portList struct {
	ts    int64
	conns map[uint32]uint32 // port -> connections
}

// setPorts keeps a report's list of ports if it is the node's newest; newest
// as in Write. The pieces of a split report share ts and add up to one list;
// an older report changes nothing.
func (s *Store) setPorts(rid int64, ports []*pb.ListenPort, ts int64, live bool, future int64) {
	s.portsMu.Lock()
	defer s.portsMu.Unlock()
	cur, ok := s.ports[rid]
	switch {
	case !ok, ts > cur.ts, live && cur.ts > future:
		cur = portList{ts: ts, conns: make(map[uint32]uint32, len(ports))}
		s.ports[rid] = cur
	case ts < cur.ts:
		return
	}
	for _, p := range ports {
		cur.conns[p.Port] = p.Conns
	}
}

func upsertPeriod(tx *sql.Tx, rid int64, iface string, p *pb.Period, ts int64, live bool, future int64) error {
	_, err := tx.Exec(`INSERT INTO traffic_period(node, iface, start, end, rx, tx, ts) VALUES (?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(node, iface, start) DO UPDATE SET end = excluded.end, rx = excluded.rx, tx = excluded.tx, ts = excluded.ts
		WHERE excluded.ts > traffic_period.ts OR ? AND traffic_period.ts > ?`,
		rid, iface, p.Start, p.End, int64(p.Rx), int64(p.Tx), ts, live, future)
	return err
}

// nf is a float column's value. It drops float32 noise: 12.3 would otherwise
// read back as 12.30000019.
func nf(v float32) sql.NullFloat64 {
	return sql.NullFloat64{Float64: math.Round(float64(v)*1000) / 1000, Valid: true}
}

// ni is an integer column's value.
func ni(v uint64) sql.NullInt64 { return sql.NullInt64{Int64: int64(v), Valid: true} }
