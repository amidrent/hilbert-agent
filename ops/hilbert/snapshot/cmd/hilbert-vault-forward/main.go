// Fixed OpenSSH forced command. Never interpret a remote command or arguments.
package main

import (
	"io"
	"net"
	"os"
	"strings"
	"syscall"
	"time"

	p "hilbert/snapshot/internal/protocol"
)

func permitted(args []string, original string) bool {
	return len(args) == 1 && original == "" && os.Getenv("SSH_TTY") == ""
}

// --scope preserves SSH's pipes and credentials. Require actual membership on
// re-entry; never read the input or start an unbounded fallback outside the slice.
func joinSlice() error {
	cg, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return err
	}
	if strings.Contains(string(cg), "/vault-transfer.slice/") {
		return nil
	}
	if os.Getenv("HILBERT_VAULT_SCOPED") != "" {
		return p.ErrProtocol
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	const run = "/usr/bin/systemd-run"
	return syscall.Exec(run, []string{run, "--user", "--quiet", "--scope", "--slice=vault-transfer.slice", "--property=RuntimeMaxSec=900", exe}, append(os.Environ(), "HILBERT_VAULT_SCOPED=1"))
}

type input struct {
	io.Reader
	idle *time.Timer
}

func (i input) Read(b []byte) (int, error) {
	n, err := i.Reader.Read(b)
	if n > 0 {
		i.idle.Reset(p.Idle)
	}
	return n, err
}
func upload(c *net.UnixConn, r input, n int64) error {
	// Hold the last byte until SSH EOF. Otherwise a close after detecting
	// trailing input would look like a valid upload to the receiver.
	var last byte
	err := p.Body(r, n, func(b []byte) error {
		n -= int64(len(b))
		if n == 0 {
			last = b[len(b)-1]
			b = b[:len(b)-1]
		}
		if len(b) == 0 {
			return nil
		}
		_, err := c.Write(b)
		return err
	})
	if err != nil {
		return err
	}
	if _, err = c.Write([]byte{last}); err != nil {
		return err
	}
	r.idle.Stop()
	return c.CloseWrite()
}
func forward(c *net.UnixConn, r input, out io.Writer) error {
	var u p.Upload
	if err := p.Read(r, &u); err != nil || !u.Valid() {
		return p.ErrProtocol
	}
	// An early BUSY or auth failure must pass through even if stdin stalls
	// or the receiver closed before we could write the manifest.
	sent := make(chan error, 1)
	go func() {
		err := p.Write(c, u)
		if err == nil {
			err = upload(c, r, u.Bytes)
		}
		sent <- err
		if err != nil {
			c.CloseWrite()
		}
	}()
	var reply p.Reply
	if err := p.Read(c, &reply); err != nil {
		return err
	}
	if reply.Status == "OK" {
		if reply.Ref != u.Ref() || reply.Code != "COMMITTED" || <-sent != nil {
			return p.ErrProtocol
		}
	} else if reply.Status != "ERROR" {
		return p.ErrProtocol
	}
	return p.Write(out, reply)
}
func main() {
	if !permitted(os.Args, os.Getenv("SSH_ORIGINAL_COMMAND")) || joinSlice() != nil {
		os.Exit(1)
	}
	deadline := time.Now().Add(p.Total)
	time.AfterFunc(p.Total, func() { os.Exit(1) })
	c, err := p.Dial(p.Socket(), uint32(os.Getuid()), deadline)
	if err != nil {
		os.Exit(1)
	}
	// SSH stdin/stdout can be blocking descriptors with no deadline support.
	idle := time.AfterFunc(p.Idle, func() { os.Exit(1) })
	if forward(c, input{os.Stdin, idle}, os.Stdout) != nil {
		os.Exit(1)
	}
}
