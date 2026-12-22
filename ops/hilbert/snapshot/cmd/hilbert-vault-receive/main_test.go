package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	p "hilbert/snapshot/internal/protocol"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func read(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	must(t, err)
	return b
}
func write(t *testing.T, path, data string) {
	t.Helper()
	must(t, os.WriteFile(path, []byte(data), 0600))
}
func node() string {
	if exe := os.Getenv("NODE24"); exe != "" {
		return exe
	}
	home, _ := os.UserHomeDir()
	path := filepath.Join(home, ".local/opt/node24/bin/node")
	if _, err := os.Stat(path); err == nil {
		return path
	}
	return "node"
}

type mock struct {
	sync.Mutex
	ops                 []string
	fail, wrong, status string
}

func (m *mock) set(fail, wrong, status string) {
	m.Lock()
	defer m.Unlock()
	m.fail = fail
	m.wrong = wrong
	m.status = status
}
func (m *mock) check(t *testing.T, want ...string) {
	t.Helper()
	m.Lock()
	defer m.Unlock()
	if !slices.Equal(want, m.ops) {
		t.Fatalf("RPCs %v want %v", m.ops, want)
	}
	m.ops = nil
}
func (m *mock) listen(t *testing.T, s *server) {
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: s.reloadSock, Net: "unix"})
	must(t, err)
	must(t, os.Chmod(s.reloadSock, 0600))
	done := make(chan struct{})
	t.Cleanup(func() { l.Close(); <-done })
	go func() {
		defer close(done)
		for {
			c, err := l.AcceptUnix()
			if err != nil {
				return
			}
			var q request
			if p.Read(c, &q) != nil || q.Token != s.reloadToken || (q.Op != "STATUS" && !q.Ref.Valid()) || (q.Op == "STATUS" && (q.SHA != "" || q.Generation != "")) {
				t.Error("bad IPC request")
				c.Close()
				continue
			}
			link, err := s.current()
			if err != nil {
				t.Error(err)
			}
			if q.Op == "PREPARE" && (q.Path != filepath.Join(s.generation(q.Generation), "vault.sqlite") || link == target(q.Ref)) {
				t.Error("PREPARE order/path")
			}
			if (q.Op == "ACTIVATE" || q.Op == "COMMIT") && link != target(q.Ref) {
				t.Error("pointer not switched")
			}
			if q.Op == "REVERT" && link == target(q.Ref) {
				t.Error("pointer not restored")
			}
			m.Lock()
			m.ops = append(m.ops, q.Op)
			status := map[string]string{"PREPARE": "PREPARED", "ACTIVATE": "ACTIVE", "COMMIT": "COMMITTED", "REVERT": "REVERTED", "STATUS": m.status}[q.Op]
			if m.fail == q.Op {
				status = "ERROR"
			}
			j, _ := s.readJournal()
			r := q.Ref
			if q.Op == "REVERT" {
				r = j.Active
			}
			if q.Op == "STATUS" {
				r = j.Active
				if j.Pending.Valid() {
					r = j.Pending
				}
				if m.fail == "COMMIT" {
					status = "ACTIVE"
				}
			}
			if m.wrong == q.Op {
				r.SHA = strings.Repeat("a", 64)
			}
			m.Unlock()
			reply := map[string]any{"ok": status != "ERROR", "id": q.ID, "status": status}
			if q.Op == "STATUS" {
				reply["status"] = "OK"
				reply["journal_state"] = status
				reply["active"] = image(r)
				reply["staged"] = nil
			} else {
				reply["generation"] = r.Generation
				reply["sha256"] = r.SHA
				if r == (p.Ref{}) {
					reply["generation"] = nil
					reply["sha256"] = nil
				}
			}
			p.Write(c, reply)
			c.Close()
		}
	}()
}

type env struct {
	s              *server
	home, sock, cg string
	u              p.Upload
	key            ed25519.PrivateKey
	data           []byte
	m              mock
}

func setup(t *testing.T) *env { return setupWithPeer(t, func(e *env) { e.m.listen(t, e.s) }) }
func setupWithPeer(t *testing.T, start func(*env)) *env {
	t.Helper()
	home := t.TempDir()
	cfg := filepath.Join(home, ".config/hilbert-vault")
	must(t, os.Mkdir(filepath.Dir(cfg), 0700))
	cmd := exec.Command(node(), "../../test/fixture.mjs", "--fixture", home)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatal(err, string(output))
	}
	write(t, filepath.Join(cfg, "transfer.token"), strings.Repeat("t", 32))
	write(t, filepath.Join(cfg, "reload.token"), strings.Repeat("r", 32))
	s, err := configure(home)
	must(t, err)
	// Keep AF_UNIX paths short even under a long test name.
	sockets, err := os.MkdirTemp("", "vault-")
	must(t, err)
	t.Cleanup(func() { os.RemoveAll(sockets) })
	s.reloadSock = filepath.Join(sockets, "reload")
	e := &env{s: s, home: home, sock: filepath.Join(sockets, "receive"), cg: filepath.Join(home, "cg")}
	key, _ := pem.Decode(read(t, filepath.Join(cfg, "worker.key")))
	raw, err := x509.ParsePKCS8PrivateKey(key.Bytes)
	must(t, err)
	e.key = raw.(ed25519.PrivateKey)
	cmd = exec.Command(node(), "../../export-snapshot.mjs", "--send", filepath.Join(home, "image"), "--token-file", filepath.Join(cfg, "transfer.token"))
	wire, err := cmd.Output()
	must(t, err)
	buf := bytes.NewBuffer(wire)
	must(t, p.Read(buf, &e.u))
	e.data = buf.Bytes()
	if !e.u.Valid() || !e.u.Verify(s.key) {
		t.Fatal("Node/Go signature mismatch")
	}
	must(t, os.Mkdir(e.cg, 0700))
	write(t, filepath.Join(e.cg, "memory.high"), "67108864")
	write(t, filepath.Join(e.cg, "memory.current"), "1234")
	write(t, filepath.Join(e.cg, "memory.events"), "high 0\noom 0\n")
	s.memory = newMonitor(e.cg)
	s.memory.pause = time.Millisecond
	e.m.status = "COMMITTED"
	start(e)
	l, err := s.listen(e.sock)
	must(t, err)
	st, err := os.Lstat(e.sock)
	must(t, err)
	if st.Mode().Perm() != 0600 {
		t.Fatal("socket ACL")
	}
	done := make(chan struct{})
	go func() { s.serve(l); close(done) }()
	t.Cleanup(func() { l.Close(); <-done; s.flight.Lock(); s.flight.Unlock() })
	return e
}
func (e *env) sign(u p.Upload) p.Upload {
	b, _ := json.Marshal(u.Payload)
	u.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(e.key, b))
	return u
}
func (e *env) version(delta int, data []byte) p.Upload {
	u := e.u
	ts, _ := time.Parse(time.RFC3339Nano, u.Created)
	ts = ts.Add(time.Duration(delta) * time.Second)
	u.Created = ts.Format("2006-01-02T15:04:05.000Z")
	u.Generation = strings.NewReplacer("-", "", ":", "", ".", "").Replace(u.Created)
	u.ID = fmt.Sprintf("00000000-1234-4000-9000-%012d", delta+10)
	u.Bytes = int64(len(data))
	sum := sha256.Sum256(data)
	u.SHA = hex.EncodeToString(sum[:])
	return e.sign(u)
}
func (e *env) dial(t *testing.T) *net.UnixConn {
	t.Helper()
	c, err := p.Dial(e.sock, e.s.uid, time.Now().Add(5*time.Second))
	must(t, err)
	return c
}
func (e *env) send(t *testing.T, u p.Upload, data []byte, code string) {
	t.Helper()
	c := e.dial(t)
	defer c.Close()
	must(t, p.Write(c, u))
	if len(data) > 0 {
		_, err := c.Write(data)
		must(t, err)
	}
	c.CloseWrite()
	var reply p.Reply
	must(t, p.Read(c, &reply))
	if reply.Code != code || (reply.Status == "OK") != (code == "COMMITTED") || (reply.Status == "OK" && reply.Ref != u.Ref()) {
		t.Fatalf("reply %s %s want %s", reply.Status, reply.Code, code)
	}
	e.s.flight.Lock()
	e.s.flight.Unlock()
}
func (e *env) current(t *testing.T, r p.Ref) {
	t.Helper()
	link, err := e.s.current()
	must(t, err)
	j, err := e.s.readJournal()
	must(t, err)
	if link != target(r) || j.Active != r || j.Pending.Valid() {
		t.Fatal("unexpected active generation or journal")
	}
}

func TestTransferAndReload(t *testing.T) {
	e := setup(t)
	e.send(t, e.u, e.data, "COMMITTED")
	e.current(t, e.u.Ref())
	e.m.check(t, "PREPARE", "ACTIVATE", "COMMIT")
	file := filepath.Join(e.s.generation(e.u.Generation), "vault.sqlite")
	n, err := regular(file)
	must(t, err)
	if n != int64(len(e.data)) {
		t.Fatal("size")
	}
	reader, err := os.Open(file)
	must(t, err)
	defer reader.Close()
	retry := e.u
	retry.ID = "11111111-1234-4000-9000-000000000000"
	e.send(t, retry, e.data, "COMMITTED")
	e.m.check(t, "STATUS")
	e.current(t, e.u.Ref())
	e.m.set("", "STATUS", "COMMITTED")
	e.send(t, retry, e.data, "RELOAD")
	e.m.check(t, "STATUS")
	next := e.version(1, e.data)
	for _, op := range []string{"PREPARE", "ACTIVATE", "COMMIT"} {
		e.m.set(op, "", "COMMITTED")
		e.send(t, next, e.data, "RELOAD")
		e.current(t, e.u.Ref())
		ops := []string{"PREPARE", "ACTIVATE", "COMMIT"}
		if op == "COMMIT" {
			ops = append(ops, "STATUS")
			e.m.check(t, append(ops, "REVERT")...)
		} else {
			e.m.check(t, append(ops[:slices.Index(ops, op)+1], "REVERT")...)
		}
	}
	e.m.set("", "ACTIVATE", "COMMITTED")
	e.send(t, next, e.data, "RELOAD")
	e.current(t, e.u.Ref())
	e.m.check(t, "PREPARE", "ACTIVATE", "REVERT")
	e.m.set("", "", "COMMITTED")
	e.send(t, next, e.data, "COMMITTED")
	e.current(t, next.Ref())
	e.m.check(t, "PREPARE", "ACTIVATE", "COMMIT")
	got := make([]byte, len(e.data))
	_, err = reader.ReadAt(got, 0)
	must(t, err)
	if !bytes.Equal(got, e.data) || !bytes.Equal(read(t, file), e.data) {
		t.Fatal("previous image changed")
	}
	e.send(t, e.u, nil, "STALE")
	e.send(t, e.version(1, []byte("different")), nil, "STALE")
	e.m.check(t)
}
func TestRejected(t *testing.T) {
	e := setup(t)
	u := e.u
	u.Token = strings.Repeat("z", 32)
	e.send(t, u, nil, "AUTH")
	u = e.u
	u.Bytes++
	e.send(t, u, nil, "AUTH")
	u = e.u
	u.Source = "other"
	e.send(t, e.sign(u), nil, "AUTH")
	u = e.u
	u.Generation = "../outside"
	e.send(t, e.sign(u), nil, "INVALID")
	u = e.u
	u.Bytes = p.MaxBytes + 1
	e.send(t, e.sign(u), nil, "INVALID")
	u = e.u
	u.ID = "invalid"
	e.send(t, u, nil, "INVALID")
	e.send(t, e.u, e.data[:len(e.data)-1], "TRANSFER")
	e.send(t, e.u, append(bytes.Clone(e.data), 0), "INVALID")
	bad := bytes.Clone(e.data)
	bad[0] = 0
	e.send(t, e.u, bad, "INVALID")
	dir := e.s.generation(e.u.Generation)
	if _, err := os.Stat(filepath.Join(dir, "vault.sqlite.part")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("leaked partial")
	}
	e.send(t, e.version(0, bad), nil, "INVALID")
	e.send(t, e.version(1, bad), bad, "INVALID")
	next := e.version(2, e.data)
	must(t, os.Symlink(dir, e.s.generation(next.Generation)))
	e.send(t, next, nil, "INVALID")
	must(t, os.Symlink(filepath.Join(e.home, "live.sqlite"), filepath.Join(dir, "vault.sqlite.part")))
	e.send(t, e.u, nil, "INVALID")
	e.current(t, p.Ref{})
	e.m.check(t)
}
func TestBusyAndPressure(t *testing.T) {
	e := setup(t)
	first := e.dial(t)
	defer first.Close()
	second := e.dial(t)
	var reply p.Reply
	must(t, p.Read(second, &reply))
	second.Close()
	if reply.Code != "BUSY" {
		t.Fatal(reply.Code)
	}
	first.CloseWrite()
	must(t, p.Read(first, &reply))
	e.s.flight.Lock()
	e.s.flight.Unlock()
	e.send(t, e.u, e.data, "COMMITTED")
	e.m.check(t, "PREPARE", "ACTIVATE", "COMMIT")
	next := e.version(1, e.data)
	write(t, filepath.Join(e.cg, "memory.current"), "67108864")
	e.send(t, next, nil, "PRESSURE")
	e.current(t, e.u.Ref())
	write(t, filepath.Join(e.cg, "memory.current"), "0")
	e.s.free = func(string) (int64, error) { return next.Bytes + batch, nil }
	e.send(t, next, nil, "SPACE")
	e.current(t, e.u.Ref())
	e.m.check(t)
}
func TestRecovery(t *testing.T) {
	e := setup(t)
	e.send(t, e.u, e.data, "COMMITTED")
	e.m.check(t, "PREPARE", "ACTIVATE", "COMMIT")
	e.s.startup = true
	e.m.set("", "STATUS", "COMMITTED")
	if _, err := e.s.recover(); err == nil {
		t.Fatal("unverified active receipt on startup")
	}
	e.m.set("", "", "COMMITTED")
	_, err := e.s.recover()
	must(t, err)
	e.m.check(t, "STATUS", "STATUS")
	u := e.version(1, e.data)
	must(t, e.s.stage(bytes.NewReader(e.data), u, e.u.Ref()))
	for _, status := range []string{"ACTIVE", "COMMITTED"} {
		must(t, e.s.save(journal{Active: e.u.Ref(), Pending: u.Ref()}))
		must(t, e.s.publish(u.Ref()))
		e.m.set("STATUS", "", status)
		if _, err := e.s.recover(); err == nil {
			t.Fatal("unverified recovery")
		}
		e.m.check(t, "STATUS")
		e.m.set("", "", status)
		_, err := e.s.recover()
		must(t, err)
		if status == "ACTIVE" {
			e.current(t, e.u.Ref())
			e.m.check(t, "STATUS", "REVERT")
		} else {
			e.current(t, u.Ref())
			e.m.check(t, "STATUS")
		}
	}
}
func TestPressureEventsAndBatch(t *testing.T) {
	e := setup(t)
	events := filepath.Join(e.cg, "memory.events")
	m := e.s.memory
	must(t, m.check(true))
	write(t, events, "high 1\noom 0\n")
	start := time.Now()
	must(t, m.check(false))
	if time.Since(start) < m.pause {
		t.Fatal("did not pause")
	}
	write(t, events, "high 1\noom 1\n")
	if m.check(false) == nil {
		t.Fatal("ignored OOM")
	}
	data := make([]byte, batch+3)
	u := e.version(1, data)
	f, err := os.CreateTemp(e.home, "part")
	must(t, err)
	defer f.Close()
	write(t, filepath.Join(e.cg, "memory.current"), "67108865")
	if e.s.stream(bytes.NewReader(data), u.Manifest, f) != errPressure {
		t.Fatal("did not abort")
	}
	st, err := f.Stat()
	must(t, err)
	if st.Size() != 4<<20 {
		t.Fatal("pressure check not at 4MiB")
	}
}
func TestCredentialSeparation(t *testing.T) {
	e := setup(t)
	path := filepath.Join(e.home, ".config/hilbert-vault/reload.token")
	must(t, os.Chmod(path, 0644))
	if _, err := configure(e.home); err == nil {
		t.Fatal("token ACL")
	}
	must(t, os.Chmod(path, 0600))
	write(t, path, e.s.token)
	if _, err := configure(e.home); err == nil {
		t.Fatal("reused token")
	}
}
