// Linux user service for authenticated Second Brain snapshot delivery.
package main

import (
	"crypto/ed25519"
	"crypto/subtle"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
	p "hilbert/snapshot/internal/protocol"
)

type server struct {
	root, reloadSock   string
	token, reloadToken string
	uid                uint32
	key                ed25519.PublicKey
	memory             *monitor
	free               func(string) (int64, error)
	flight             sync.Mutex
	startup            bool
}

func configure(home string) (*server, error) {
	cfg := filepath.Join(home, ".config/hilbert-vault")
	transfer, err := privateFile(filepath.Join(cfg, "transfer.token"))
	if err != nil {
		return nil, err
	}
	reload, err := privateFile(filepath.Join(cfg, "reload.token"))
	if err != nil {
		return nil, err
	}
	pub, err := privateFile(filepath.Join(cfg, "worker.pub"))
	if err != nil {
		return nil, err
	}
	block, rest := pem.Decode(pub)
	if block == nil || block.Type != "PUBLIC KEY" || len(rest) != 0 {
		return nil, p.ErrProtocol
	}
	key, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	ed, ok := key.(ed25519.PublicKey)
	if !ok {
		return nil, p.ErrProtocol
	}
	s := &server{
		root:       filepath.Join(home, ".local/state/hilbert-sb"),
		reloadSock: filepath.Join(p.Runtime(), "hilbert-sb/reload.sock"),
		uid:        uint32(os.Getuid()), key: ed, free: freeSpace, startup: true,
		token:       strings.TrimSpace(string(transfer)),
		reloadToken: strings.TrimSpace(string(reload)),
	}
	if len(s.token) < 32 || len(s.reloadToken) < 32 || s.token == s.reloadToken {
		return nil, p.ErrProtocol
	}
	return s, nil
}
func (s *server) listen(path string) (*net.UnixListener, error) {
	for _, dir := range []string{s.root, filepath.Join(s.root, "snapshots"), filepath.Dir(path)} {
		if err := directory(dir, true); err != nil {
			return nil, err
		}
	}
	if st, err := os.Lstat(path); err == nil {
		if st.Mode()&os.ModeSocket == 0 {
			return nil, p.ErrProtocol
		}
		if err = os.Remove(path); err != nil {
			return nil, err
		}
	}
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	if err = os.Chmod(path, 0600); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

type input struct {
	*net.UnixConn
	deadline time.Time
}

func (i input) Read(b []byte) (int, error) {
	d := time.Now().Add(p.Idle)
	if d.After(i.deadline) {
		d = i.deadline
	}
	if err := i.SetReadDeadline(d); err != nil {
		return 0, err
	}
	return i.UnixConn.Read(b)
}
func (s *server) receive(r input) p.Reply {
	var u p.Upload
	reply := p.Reply{Status: "ERROR", Code: "INVALID"}
	if p.Read(r, &u) != nil || !u.Valid() {
		return reply
	}
	reply.Ref = u.Ref()
	if subtle.ConstantTimeCompare([]byte(u.Token), []byte(s.token)) != 1 || !u.Verify(s.key) {
		reply.Code = "AUTH"
		return reply
	}
	old, err := s.recover()
	if err != nil {
		reply.Code = "UNAVAILABLE"
		return reply
	}
	if u.Generation < old.Generation || (u.Generation == old.Generation && u.SHA != old.SHA) {
		reply.Code = "STALE"
		return reply
	}
	if err = s.memory.check(true); err == nil {
		err = s.stage(r, u, old)
	}
	if err != nil {
		switch {
		case errors.Is(err, errPressure):
			reply.Code = "PRESSURE"
		case errors.Is(err, errSpace):
			reply.Code = "SPACE"
		case !errors.Is(err, p.ErrProtocol):
			reply.Code = "TRANSFER"
		}
		return reply
	}
	// Leave time for all three 5 s RPCs plus a possible REVERT. Do not
	// begin a swap once the stream has exhausted its total budget.
	if time.Until(r.deadline) < 20*time.Second {
		reply.Code = "TIMEOUT"
		return reply
	}
	if u.Generation == old.Generation {
		err = s.expect("STATUS", "COMMITTED", old)
	} else {
		err = s.activate(old, u.Ref())
	}
	if err != nil {
		reply.Code = "RELOAD"
		return reply
	}
	reply.Status = "OK"
	reply.Code = "COMMITTED"
	return reply
}
func (s *server) serve(l *net.UnixListener) error {
	for {
		c, err := l.AcceptUnix()
		if err != nil {
			return err
		}
		if p.Peer(c, s.uid) != nil {
			c.Close()
			continue
		}
		if !s.flight.TryLock() {
			c.SetWriteDeadline(time.Now().Add(time.Second))
			p.Write(c, p.Reply{Status: "ERROR", Code: "BUSY"})
			c.Close()
			continue
		}
		go func() {
			defer s.flight.Unlock()
			defer c.Close()
			deadline := time.Now().Add(p.Total)
			c.SetDeadline(deadline)
			reply := s.receive(input{c, deadline})
			if reply.Status != "OK" {
				fmt.Fprintln(os.Stderr, "snapshot rejected:", reply.Code)
			}
			p.Write(c, reply)
		}()
	}
}
func run() error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	s, err := configure(home)
	if err != nil {
		return err
	}
	if s.memory, err = serviceMonitor(); err != nil {
		return err
	}
	if err = directory(s.root, true); err != nil {
		return err
	}
	lock, err := os.Open(s.root)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err = unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return err
	}
	l, err := s.listen(p.Socket())
	if err != nil {
		return err
	}
	defer l.Close()
	if _, err = s.recover(); err != nil {
		fmt.Fprintln(os.Stderr, "snapshot recovery pending")
	}
	return s.serve(l)
}
func main() {
	unix.Umask(0077)
	if len(os.Args) != 1 || run() != nil {
		fmt.Fprintln(os.Stderr, "snapshot receiver unavailable")
		os.Exit(1)
	}
}
