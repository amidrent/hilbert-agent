package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

// Exercise the production framed receiver, not just a JS client or a fake MCP.
func TestT12Interop(t *testing.T) {
	root := os.Getenv("PERSONAL_INTEL_T12")
	if root == "" {
		root, _ = filepath.Abs("../../../../../../personal-intel-t12")
		if _, err := os.Stat(root); os.IsNotExist(err) {
			t.Skip("private T12 checkout required")
		}
	}
	e := setupWithPeer(t, func(e *env) {
		// Resolve the real CLI and modules through a private symlink tree so the
		// required native binding never lands in the other worktree.
		overlay := t.TempDir()
		native := filepath.Join(overlay, "lib/fts-readonly")
		must(t, os.MkdirAll(native, 0700))
		for _, name := range []string{"bin", "src"} {
			must(t, os.Symlink(filepath.Join(root, name), filepath.Join(overlay, name)))
		}
		mods, err := filepath.Glob(filepath.Join(root, "lib/fts-readonly/*.mjs"))
		must(t, err)
		for _, mod := range mods {
			must(t, os.Symlink(mod, filepath.Join(native, filepath.Base(mod))))
		}
		exe, err := exec.LookPath(node())
		must(t, err)
		exe, err = filepath.EvalSymlinks(exe)
		must(t, err)
		binding := filepath.Join(native, "peercred.node")
		cc := exec.Command("cc", "-shared", "-fPIC", "-O2", "-I", filepath.Join(filepath.Dir(exe), "../include/node"), filepath.Join(root, "lib/fts-readonly/peercred.c"), "-o", binding)
		if out, err := cc.CombinedOutput(); err != nil {
			t.Fatal(err, string(out))
		}
		must(t, os.Chmod(binding, 0500))
		cmd := exec.Command(node(), "--preserve-symlinks-main", "--preserve-symlinks", filepath.Join(overlay, "bin/sb-mcp.mjs"), "--fts-only", "--project", "shared", "--reload-sock", e.s.reloadSock, "--reload-token-file", filepath.Join(e.home, ".config/hilbert-vault/reload.token"))
		cmd.Env = []string{"HOME=" + e.home, "SB_PROJECTS=shared"}
		cmd.Stderr = os.Stderr
		in, err := cmd.StdinPipe()
		must(t, err)
		must(t, cmd.Start())
		t.Cleanup(func() { in.Close(); cmd.Wait() })
		until := time.Now().Add(5 * time.Second)
		for {
			r, err := e.s.rpc("STATUS", e.u.Ref())
			if err == nil && r.Active == nil && r.Phase == "COMMITTED" {
				break
			}
			if time.Now().After(until) {
				t.Fatal("no dark-stage status", err)
			}
			time.Sleep(20 * time.Millisecond)
		}
	})
	// Use the real private schema with synthetic public rows, never the live DB.
	path := filepath.Join(e.home, "synthetic.sqlite")
	makeDB := exec.Command(node(), "--input-type=module", "-e", `import {fixture} from './test/fts-readonly/fixture.mjs';import {copyFileSync} from 'node:fs';let cleanup;try {const f=fixture({after(fn){cleanup=fn}});copyFileSync(f.make('Hilbert').path,process.argv[1])}finally{cleanup?.()}`, path)
	makeDB.Dir = root
	makeDB.Env = []string{"HOME=" + e.home, "SB_PROJECTS=shared"}
	if out, err := makeDB.CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
	outDir := filepath.Join(e.home, "real-image")
	cmd := exec.Command(node(), "../../export-snapshot.mjs", "--source", path, "--key", filepath.Join(e.home, ".config/hilbert-vault/worker.key"), "--out", outDir)
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatal(err, string(b))
	}
	data := read(t, filepath.Join(outDir, "vault.sqlite"))
	u := e.version(1, data)
	e.send(t, u, data, "COMMITTED")
	e.send(t, u, data, "COMMITTED")
	next := e.version(2, data)
	must(t, e.s.stage(bytes.NewReader(data), next, u.Ref()))
	swap := func() {
		must(t, e.s.save(journal{Active: u.Ref(), Pending: next.Ref()}))
		must(t, e.s.expect("PREPARE", "PREPARED", next.Ref()))
		must(t, e.s.publish(next.Ref()))
		must(t, e.s.expect("ACTIVATE", "ACTIVE", next.Ref()))
	}
	swap()
	_, err := e.s.recover()
	must(t, err)
	e.current(t, u.Ref())
	e.send(t, u, data, "COMMITTED")
	next = e.version(3, data)
	must(t, e.s.stage(bytes.NewReader(data), next, u.Ref()))
	swap()
	must(t, e.s.expect("COMMIT", "COMMITTED", next.Ref()))
	// Simulate receiver death before local receipt fsync.
	_, err = e.s.recover()
	must(t, err)
	e.current(t, next.Ref())
	e.send(t, next, data, "COMMITTED")
}
