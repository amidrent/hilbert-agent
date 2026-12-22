package main

import (
	"bytes"
	"io"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

	p "hilbert/snapshot/internal/protocol"
)

func TestForcedCommand(t *testing.T) {
	t.Setenv("SSH_TTY", "")
	if !permitted([]string{"cmd"}, "") || permitted([]string{"cmd", "arg"}, "") || permitted([]string{"cmd"}, " ") {
		t.Fatal("forced command")
	}
	t.Setenv("SSH_TTY", "/dev/pts/0")
	if permitted([]string{"cmd"}, "") {
		t.Fatal("pty")
	}
}
func TestForward(t *testing.T) {
	for _, delta := range []int{-1, 0, 1} {
		size := p.Chunk + 8
		var u p.Upload
		u.Bytes = int64(size)
		u.ID = "f984599b-af6b-4e8b-92e9-878d61dececb"
		u.Generation = "20250101T000000000Z"
		u.SHA = strings.Repeat("0", 64)
		u.Token = strings.Repeat("t", 32)
		var in, out bytes.Buffer
		p.Write(&in, u)
		in.Write(bytes.Repeat([]byte{'z'}, size+delta))
		path := filepath.Join(t.TempDir(), "s")
		l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
		if err != nil {
			t.Fatal(err)
		}
		c, err := net.DialUnix("unix", nil, l.Addr().(*net.UnixAddr))
		if err != nil {
			t.Fatal(err)
		}
		other, err := l.AcceptUnix()
		if err != nil {
			t.Fatal(err)
		}
		l.Close()
		c.SetDeadline(time.Now().Add(2 * time.Second))
		other.SetDeadline(time.Now().Add(2 * time.Second))
		done := make(chan error, 1)
		idle := time.NewTimer(time.Hour)
		go func() { done <- forward(c, input{&in, idle}, &out) }()
		var got p.Upload
		if p.Read(other, &got) != nil || got != u {
			t.Fatal("manifest changed")
		}
		b, err := io.ReadAll(other)
		if err != nil {
			t.Fatal(err)
		}
		if (delta == 0) != (len(b) == size) {
			t.Fatal("bad input appeared complete", delta, len(b))
		}
		p.Write(other, p.Reply{Ref: u.Ref(), Status: "OK", Code: "COMMITTED"})
		err = <-done
		idle.Stop()
		c.Close()
		other.Close()
		if delta != 0 && (err == nil || out.Len() != 0) {
			t.Fatal("accepted bad stream")
		}
		var reply p.Reply
		if delta == 0 && (err != nil || p.Read(&out, &reply) != nil || reply.Status != "OK") {
			t.Fatal(err, reply)
		}
	}
}
