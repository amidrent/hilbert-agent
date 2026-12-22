package main

import (
	"bytes"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	p "hilbert/snapshot/internal/protocol"
)

// A valid signature cannot substitute for a bounded independent RO probe.
func TestSignedInvalidSQLite(t *testing.T) {
	e := setup(t)
	for i, sql := range []string{
		"DROP TABLE sb_fts",
		"UPDATE sb_items SET project='other'",
		"UPDATE sb_items SET visibility='private'",
		"INSERT INTO sb_vectors VALUES('three',zeroblob(16))",
		"INSERT INTO sb_fts(sb_fts) VALUES('delete-all')",
		"PRAGMA user_version=1",
		"PRAGMA journal_mode=WAL",
	} {
		file := filepath.Join(e.home, "invalid.sqlite")
		must(t, os.WriteFile(file, e.data, 0600))
		cmd := exec.Command(node(), "--input-type=module", "-e", `import { DatabaseSync } from 'node:sqlite'; const db=new DatabaseSync(process.argv[1]);db.exec(process.argv[2]);db.close()`, file, sql)
		must(t, cmd.Run())
		data := read(t, file)
		u := e.version(i+1, data)
		e.send(t, u, data, "INVALID")
		if !bytes.Equal(read(t, filepath.Join(e.s.generation(u.Generation), "vault.sqlite")), data) {
			t.Fatal("validation modified image")
		}
	}
	e.current(t, p.Ref{})
	e.m.check(t)
}
func TestUnprovenRevert(t *testing.T) {
	e := setup(t)
	e.m.set("ACTIVATE", "REVERT", "ACTIVE")
	e.send(t, e.u, e.data, "RELOAD")
	e.m.check(t, "PREPARE", "ACTIVATE", "REVERT")
	j, err := e.s.readJournal()
	must(t, err)
	if j.Pending != e.u.Ref() {
		t.Fatal("lost pending journal")
	}
	if _, err = os.Lstat(filepath.Join(e.s.root, "current")); !os.IsNotExist(err) {
		t.Fatal("first failed publish left pointer")
	}
	e.m.set("STATUS", "", "")
	e.send(t, e.u, nil, "UNAVAILABLE")
	e.m.check(t, "STATUS")
	e.m.set("", "", "ACTIVE")
	e.send(t, e.u, e.data, "COMMITTED")
	e.m.check(t, "STATUS", "REVERT", "PREPARE", "ACTIVATE", "COMMIT")
}
func TestSymlinkedSnapshotsRoot(t *testing.T) {
	e := setup(t)
	root := filepath.Join(e.s.root, "snapshots")
	must(t, os.Rename(root, root+"-old"))
	must(t, os.Symlink(e.home, root))
	e.send(t, e.u, nil, "UNAVAILABLE")
	e.m.check(t)
}
func TestRPCDeadline(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "s")
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	must(t, err)
	defer l.Close()
	must(t, os.Chmod(path, 0600))
	s := &server{uid: uint32(os.Getuid()), reloadSock: path}
	// Allow connect and write, but never send a reply.
	start := time.Now()
	_, err = s.rpc("STATUS", p.Ref{})
	if !errors.Is(err, p.ErrProtocol) || time.Since(start) < 4900*time.Millisecond || time.Since(start) > 6*time.Second {
		t.Fatal("RPC did not time out at 5s", err, time.Since(start))
	}
}

func TestHostReserve(t *testing.T) {
	m := newMonitor()
	m.meminfo = filepath.Join(t.TempDir(), "meminfo")
	write(t, m.meminfo, "MemAvailable: 600000 kB\n")
	must(t, m.check(true))
	m.lowSince = time.Now().Add(-time.Minute)
	if m.check(true) == nil {
		t.Fatal("sustained pressure")
	}
	write(t, m.meminfo, "MemAvailable: 900000 kB\n")
	must(t, m.check(true))
	write(t, m.meminfo, "MemAvailable: 512000 kB\n")
	if m.check(true) == nil {
		t.Fatal("emergency floor")
	}
}
