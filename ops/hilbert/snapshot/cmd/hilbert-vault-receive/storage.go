package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
	p "hilbert/snapshot/internal/protocol"
)

const batch = 4 << 20

var errSpace = errors.New("insufficient disk space")

func directory(dir string, create bool) error {
	if !filepath.IsAbs(dir) || filepath.Clean(dir) != dir {
		return p.ErrProtocol
	}
	if create {
		// Do not let MkdirAll create anything beyond a linked ancestor.
		for parent := filepath.Dir(dir); parent != "/"; parent = filepath.Dir(parent) {
			info, err := os.Lstat(parent)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err != nil || !info.IsDir() {
				return p.ErrProtocol
			}
		}
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}
	real, err := filepath.EvalSymlinks(dir)
	if err != nil || real != dir {
		return p.ErrProtocol
	}
	st, err := os.Lstat(dir)
	if err != nil || !st.IsDir() || st.Mode().Perm() != 0700 || st.Sys().(*syscall.Stat_t).Uid != uint32(os.Getuid()) {
		return p.ErrProtocol
	}
	return nil
}
func regular(path string) (int64, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return 0, err
	}
	stat := st.Sys().(*syscall.Stat_t)
	if !st.Mode().IsRegular() || st.Mode().Perm() != 0600 || stat.Uid != uint32(os.Getuid()) || stat.Nlink != 1 {
		return 0, p.ErrProtocol
	}
	return st.Size(), nil
}
func privateFile(path string) ([]byte, error) {
	n, err := regular(path)
	if err != nil {
		return nil, err
	}
	if n < 1 || n > p.Frame {
		return nil, p.ErrProtocol
	}
	return os.ReadFile(path)
}
func syncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}
func atomicJSON(dir, name string, v any) error {
	f, err := os.CreateTemp(dir, ".writing-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(v)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = os.Rename(f.Name(), filepath.Join(dir, name)); err != nil {
		return err
	}
	return syncDir(dir)
}
func (s *server) generation(gen string) string { return filepath.Join(s.root, "snapshots", gen) }
func (s *server) pinned(ref p.Ref) (p.Manifest, error) {
	dir := s.generation(ref.Generation)
	var m p.Manifest
	if directory(dir, false) != nil {
		return m, p.ErrProtocol
	}
	b, err := privateFile(filepath.Join(dir, "manifest.json"))
	if err != nil || json.Unmarshal(b, &m) != nil || m.Generation != ref.Generation || m.SHA != ref.SHA || !m.Verify(s.key) {
		return m, p.ErrProtocol
	}
	return m, nil
}
func (s *server) intact(ref p.Ref) bool {
	m, err := s.pinned(ref)
	if err != nil {
		return false
	}
	n, err := regular(filepath.Join(s.generation(ref.Generation), "vault.sqlite"))
	return err == nil && n == m.Bytes
}
func freeSpace(dir string) (int64, error) {
	var st unix.Statfs_t
	if err := unix.Statfs(dir, &st); err != nil {
		return 0, err
	}
	return int64(st.Bavail) * st.Bsize, nil
}

// Keep the pin even on an interrupted stream: the same generation must never
// be reused for a different digest. Only an uncommitted .part may be discarded.
func (s *server) prepare(u p.Upload) (bool, error) {
	dir := s.generation(u.Generation)
	if err := os.Mkdir(dir, 0700); err == nil {
		if err = atomicJSON(dir, "manifest.json", u.Manifest); err != nil {
			return false, err
		}
		return false, syncDir(filepath.Dir(dir))
	} else if !errors.Is(err, os.ErrExist) {
		return false, err
	}
	m, err := s.pinned(u.Ref())
	if err != nil || m.Payload != u.Payload {
		return false, p.ErrProtocol
	}
	files, err := os.ReadDir(dir)
	if err != nil {
		return false, err
	}
	exists := false
	for _, file := range files {
		path := filepath.Join(dir, file.Name())
		if _, err := regular(path); err != nil {
			return false, err
		}
		switch file.Name() {
		case "manifest.json":
		case "vault.sqlite":
			exists = true
		case "vault.sqlite.part":
			if err := os.Remove(path); err != nil {
				return false, err
			}
		default:
			return false, p.ErrProtocol
		}
	}
	return exists, nil
}
func evict(f *os.File, start, n int64) error {
	fd := int(f.Fd())
	if err := unix.Fdatasync(fd); err != nil {
		return err
	}
	return unix.Fadvise(fd, start, n, unix.FADV_DONTNEED)
}
func (s *server) stream(r io.Reader, m p.Manifest, dst *os.File) error {
	h := sha256.New()
	var offset, flushed int64
	err := p.Body(r, m.Bytes, func(b []byte) error {
		h.Write(b)
		if dst != nil {
			if _, err := dst.Write(b); err != nil {
				return err
			}
		}
		offset += int64(len(b))
		if offset-flushed == batch || offset == m.Bytes {
			if dst != nil {
				if err := evict(dst, flushed, offset-flushed); err != nil {
					return err
				}
			}
			if src, ok := r.(*os.File); ok {
				if err := unix.Fadvise(int(src.Fd()), flushed, offset-flushed, unix.FADV_DONTNEED); err != nil {
					return err
				}
			}
			flushed = offset
			return s.memory.check(false)
		}
		return nil
	})
	if err != nil {
		return err
	}
	if hex.EncodeToString(h.Sum(nil)) != m.SHA {
		return p.ErrProtocol
	}
	return nil
}
func (s *server) stage(r io.Reader, u p.Upload, old p.Ref) error {
	dir := s.generation(u.Generation)
	final := filepath.Join(dir, "vault.sqlite")
	exists, err := s.prepare(u)
	if err != nil {
		return err
	}
	if exists {
		// A lost ACK or a failed reload: still authenticate the entire retry and
		// compare the retained file, never overwrite an image held by a reader.
		if err = s.stream(r, u.Manifest, nil); err != nil {
			return err
		}
		if !s.intact(u.Ref()) {
			return p.ErrProtocol
		}
		f, err := os.Open(final)
		if err != nil {
			return err
		}
		defer f.Close()
		if err = s.stream(f, u.Manifest, nil); err != nil {
			return err
		}
	} else {
		if old.Generation == u.Generation {
			return p.ErrProtocol
		}
		var reserve int64
		if old.Valid() {
			reserve, err = regular(filepath.Join(s.generation(old.Generation), "vault.sqlite"))
			if err != nil {
				return err
			}
		}
		space, err := s.free(dir)
		if err != nil || space < u.Bytes+reserve+batch {
			return errSpace
		}
		part := final + ".part"
		f, err := os.OpenFile(part, os.O_CREATE|os.O_EXCL|os.O_WRONLY|unix.O_NOFOLLOW, 0600)
		if err != nil {
			return err
		}
		defer os.Remove(part)
		err = s.stream(r, u.Manifest, f)
		if err == nil {
			err = f.Sync()
		}
		if closeErr := f.Close(); err == nil {
			err = closeErr
		}
		if err != nil {
			return err
		}
		if err = unix.Renameat2(unix.AT_FDCWD, part, unix.AT_FDCWD, final, unix.RENAME_NOREPLACE); err != nil {
			return err
		}
		if err = syncDir(dir); err != nil {
			return err
		}
	}
	f, err := os.Open(final)
	if err != nil {
		return err
	}
	defer f.Close()
	defer unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED)
	if !validateSQLite(final, f) {
		return p.ErrProtocol
	}
	return s.memory.check(false)
}
