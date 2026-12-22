package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	p "hilbert/snapshot/internal/protocol"
)

// Explicit opt-in, worker only. Never log paths, keys or rows. Put just the
// hub-side stream + validation (not the exporter or compiler) under the caps.
func TestRealOnlineBackup(t *testing.T) {
	if os.Getenv("HILBERT_TEST_REAL_DB") != "1" {
		t.Skip("worker-only live database test")
	}
	if dir := os.Getenv("HILBERT_TEST_STAGE"); dir != "" {
		var u p.Upload
		must(t, json.Unmarshal(read(t, filepath.Join(dir, "image/manifest.json")), &u.Manifest))
		path := filepath.Join(dir, "image/vault.sqlite")
		f, err := os.Open(path)
		must(t, err)
		defer f.Close()
		leaf := filepath.Join("/sys/fs/cgroup", strings.TrimPrefix(strings.TrimSpace(string(read(t, "/proc/self/cgroup"))), "0::/"))
		s := &server{root: dir, free: freeSpace, memory: newMonitor(leaf)}
		must(t, os.Mkdir(filepath.Join(dir, "snapshots"), 0700))
		must(t, s.memory.check(true))
		start := time.Now()
		err = s.stage(f, u, p.Ref{})
		peak, _ := number(leaf, "memory.peak")
		t.Logf("bytes=%d, stage + validation=%v, memory.peak=%d", u.Bytes, time.Since(start), peak)
		must(t, err)
		return
	}
	dir, err := os.MkdirTemp(".", ".private-export-")
	must(t, err)
	defer os.RemoveAll(dir)
	dir, err = filepath.Abs(dir)
	must(t, err)
	keys, out := filepath.Join(dir, "keys"), filepath.Join(dir, "image")
	const exporter = "../../export-snapshot.mjs"
	must(t, exec.Command(node(), exporter, "--test-keys", keys).Run())
	must(t, exec.Command(node(), exporter, "--key", filepath.Join(keys, "worker.key"), "--out", out).Run())
	exe, err := os.Executable()
	must(t, err)
	cmd := exec.Command("systemd-run", "--user", "--quiet", "--scope", "-p", "MemoryHigh=64M", "-p", "MemoryMax=80M", "-p", "MemorySwapMax=0", exe, "-test.v", "-test.run=^TestRealOnlineBackup$")
	cmd.Env = append(os.Environ(), "HILBERT_TEST_STAGE="+dir, "GOMEMLIMIT=20MiB", "GOMAXPROCS=2")
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	must(t, cmd.Run())
}
