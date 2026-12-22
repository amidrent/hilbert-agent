package protocol

import (
	"bytes"
	"encoding/binary"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

func TestFrames(t *testing.T) {
	var b bytes.Buffer
	for _, s := range []string{"", strings.Repeat("x", Frame-2)} {
		b.Reset()
		if err := Write(&b, s); err != nil {
			t.Fatal(err)
		}
		if int(binary.BigEndian.Uint32(b.Bytes())) != len(s)+2 {
			t.Fatal("length encoding")
		}
		var got string
		if Read(iotest.OneByteReader(&b), &got) != nil || got != s {
			t.Fatal("fragmented frame")
		}
	}
	if Write(&b, strings.Repeat("x", Frame)) == nil {
		t.Fatal("oversize")
	}
	for _, s := range []string{"", `{} {}`, `{"extra":true}`, "\"\xff\"", strings.Repeat(" ", Frame+1)} {
		b.Reset()
		binary.Write(&b, binary.BigEndian, uint32(len(s)))
		b.WriteString(s)
		if Read(&b, &Reply{}) == nil {
			t.Fatal("accepted invalid frame")
		}
	}
	if Read(bytes.NewReader([]byte{0, 0, 0, 3, '{', '}'}), &Reply{}) == nil {
		t.Fatal("short frame")
	}
}
func TestBodyBounds(t *testing.T) {
	b := make([]byte, 2*Chunk+1)
	calls := 0
	if err := Body(bytes.NewReader(b), int64(len(b)), func(data []byte) error {
		calls++
		if len(data) > 256<<10 {
			t.Fatal("chunk")
		}
		return nil
	}); err != nil || calls != 3 {
		t.Fatal(err, calls)
	}
	for _, n := range []int64{-1, 0, 1, MaxBytes + 1} {
		if Body(bytes.NewReader(nil), n, func([]byte) error { return nil }) == nil {
			t.Fatal(n)
		}
	}
	if Body(strings.NewReader("1"), 1, func([]byte) error { return io.ErrClosedPipe }) != io.ErrClosedPipe {
		t.Fatal("ignored failure")
	}
}
func TestPeerAndDeadlines(t *testing.T) {
	if Connect > 5*time.Second || Idle > 30*time.Second || Total > 15*time.Minute {
		t.Fatal("deadline")
	}
	path := filepath.Join(t.TempDir(), "sock")
	t.Setenv("HILBERT_VAULT_RECEIVE_SOCK", path)
	l, err := net.Listen("unix", Socket())
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if err = os.Chmod(path, 0660); err != nil {
		t.Fatal(err)
	}
	if _, err = Dial(path, uint32(os.Getuid()), time.Now().Add(time.Second)); err == nil {
		t.Fatal("permissive socket")
	}
	if err = os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = Dial(path, uint32(os.Getuid()+1), time.Now().Add(time.Second)); err == nil {
		t.Fatal("UID mismatch")
	}
	c, err := Dial(path, uint32(os.Getuid()), time.Now().Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
}
