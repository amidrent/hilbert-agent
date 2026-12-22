// Package protocol is shared by the restricted SSH command and receiver.
package protocol

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

const (
	MaxBytes = 2 << 30
	Chunk    = 256 << 10
	Frame    = 4096
	Connect  = 5 * time.Second
	Idle     = 30 * time.Second
	Total    = 15 * time.Minute
)

// Payload order is part of the signing contract. All strings are restricted ASCII.
type Payload struct {
	Bytes      int64  `json:"bytes"`
	Created    string `json:"created_at"`
	FTS        string `json:"fts_version"`
	Generation string `json:"generation"`
	KeyID      string `json:"key_id"`
	Schema     int    `json:"schema_version"`
	SHA        string `json:"sha256"`
	Source     string `json:"source_id"`
}
type Manifest struct {
	Payload
	Signature string `json:"signature"`
}
type Upload struct {
	Manifest
	ID    string `json:"request_id"`
	Token string `json:"token"`
}
type Ref struct {
	ID         string `json:"id"`
	Generation string `json:"generation"`
	SHA        string `json:"sha256"`
}
type Reply struct {
	Ref
	Status string `json:"status"`
	Code   string `json:"code"`
}

var uuid = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
var digest = regexp.MustCompile(`^[0-9a-f]{64}$`)

const layout = "20060102T150405000Z"

func (u Upload) Ref() Ref { return Ref{u.ID, u.Generation, u.SHA} }
func (r Ref) Valid() bool {
	// The final three digits before Z are milliseconds.
	if len(r.Generation) != len(layout) {
		return false
	}
	_, err := time.Parse("20060102T150405.000Z", r.Generation[:15]+"."+r.Generation[15:])
	return err == nil && uuid.MatchString(r.ID) && digest.MatchString(r.SHA)
}
func (u Upload) Valid() bool {
	return u.Ref().Valid() && u.Bytes > 0 && u.Bytes <= MaxBytes && len(u.Token) >= 32
}
func (m Manifest) Verify(key ed25519.PublicKey) bool {
	t, err := time.Parse("2006-01-02T15:04:05.000Z", m.Created)
	if err != nil || t.Format("2006-01-02T15:04:05.000Z") != m.Created ||
		t.Format("20060102T150405")+m.Created[20:] != m.Generation ||
		m.Source != "second-brain/shared" || m.Schema != 4 || m.FTS != "fts5" ||
		!digest.MatchString(m.SHA) || m.Bytes <= 0 || m.Bytes > MaxBytes {
		return false
	}
	der, err := x509.MarshalPKIXPublicKey(key)
	hash := sha256.Sum256(der)
	if err != nil || hex.EncodeToString(hash[:]) != m.KeyID {
		return false
	}
	sig, err := base64.StdEncoding.Strict().DecodeString(m.Signature)
	data, _ := json.Marshal(m.Payload)
	return err == nil && ed25519.Verify(key, data, sig)
}

var ErrProtocol = errors.New("invalid snapshot protocol")

func Read(r io.Reader, v any) error {
	var n uint32
	if err := binary.Read(r, binary.BigEndian, &n); err != nil {
		return err
	}
	if n == 0 || n > Frame {
		return ErrProtocol
	}
	data := make([]byte, n)
	if _, err := io.ReadFull(r, data); err != nil {
		return err
	}
	if !utf8.Valid(data) || !json.Valid(data) {
		return ErrProtocol
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	return dec.Decode(v)
}
func Write(w io.Writer, v any) error {
	b, err := json.Marshal(v)
	if err != nil || len(b) > Frame {
		return ErrProtocol
	}
	if err = binary.Write(w, binary.BigEndian, uint32(len(b))); err != nil {
		return err
	}
	n, err := w.Write(b)
	if err == nil && n != len(b) {
		return io.ErrShortWrite
	}
	return err
}

// Body never reads ahead past the single extra byte needed to disprove EOF.
func Body(r io.Reader, n int64, consume func([]byte) error) error {
	if n < 1 || n > MaxBytes {
		return ErrProtocol
	}
	buf := make([]byte, Chunk)
	for n > 0 {
		size := min(n, Chunk)
		if _, err := io.ReadFull(r, buf[:size]); err != nil {
			return err
		}
		if err := consume(buf[:size]); err != nil {
			return err
		}
		n -= size
	}
	if _, err := io.ReadFull(r, buf[:1]); err != io.EOF {
		return ErrProtocol
	}
	return nil
}

func Runtime() string {
	if dir := os.Getenv("XDG_RUNTIME_DIR"); dir != "" {
		return dir
	}
	return "/run/user/" + strconv.Itoa(os.Getuid())
}
func Socket() string {
	if path := os.Getenv("HILBERT_VAULT_RECEIVE_SOCK"); path != "" {
		return path
	}
	return filepath.Join(Runtime(), "hilbert-vault/receive.sock")
}
func Peer(c *net.UnixConn, uid uint32) error {
	raw, err := c.SyscallConn()
	if err != nil {
		return err
	}
	var cred *unix.Ucred
	if err = raw.Control(func(fd uintptr) { cred, _ = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED) }); err != nil {
		return err
	}
	if cred == nil || cred.Uid != uid {
		return ErrProtocol
	}
	return nil
}
func Dial(path string, uid uint32, deadline time.Time) (*net.UnixConn, error) {
	st, err := os.Lstat(path)
	if err != nil || st.Mode()&os.ModeSocket == 0 || st.Mode().Perm() != 0600 {
		return nil, ErrProtocol
	}
	d := net.Dialer{Timeout: Connect, Deadline: deadline}
	c, err := d.Dial("unix", path)
	if err != nil {
		return nil, err
	}
	conn := c.(*net.UnixConn)
	if err = Peer(conn, uid); err == nil {
		err = conn.SetDeadline(deadline)
	}
	if err != nil {
		conn.Close()
		return nil, err
	}
	return conn, nil
}
