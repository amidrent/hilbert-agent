package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"

	p "hilbert/snapshot/internal/protocol"
)

// A single atomic record keeps the last receipt until COMMIT has succeeded.
type journal struct {
	Active  p.Ref `json:"active"`
	Pending p.Ref `json:"pending"`
}
type request struct {
	p.Ref
	Op    string `json:"op"`
	Token string `json:"token"`
	Path  string `json:"path,omitempty"`
}

func (s *server) rpc(op string, r p.Ref) (p.Reply, error) {
	c, err := p.Dial(s.reloadSock, s.uid, time.Now().Add(5*time.Second))
	if err != nil {
		return p.Reply{}, err
	}
	defer c.Close()
	q := request{Ref: r, Op: op, Token: s.reloadToken}
	if op == "PREPARE" {
		q.Path = filepath.Join(s.generation(r.Generation), "vault.sqlite")
	}
	if err = p.Write(c, q); err != nil {
		return p.Reply{}, err
	}
	var reply p.Reply
	if err = p.Read(c, &reply); err != nil || reply.Ref != r {
		return p.Reply{}, p.ErrProtocol
	}
	return reply, nil
}
func (s *server) expect(op, status string, r p.Ref) error {
	reply, err := s.rpc(op, r)
	if err != nil || reply.Status != status {
		return p.ErrProtocol
	}
	return nil
}
func (s *server) save(j journal) error { return atomicJSON(s.root, "receipt.json", j) }
func (s *server) readJournal() (journal, error) {
	var j journal
	b, err := privateFile(filepath.Join(s.root, "receipt.json"))
	if errors.Is(err, os.ErrNotExist) {
		return j, nil
	}
	valid := func(r p.Ref) bool { return r == (p.Ref{}) || r.Valid() }
	if err != nil || json.Unmarshal(b, &j) != nil || !valid(j.Pending) || !valid(j.Active) ||
		(j.Pending.Valid() && j.Pending.Generation <= j.Active.Generation) {
		return j, p.ErrProtocol
	}
	return j, nil
}
func (s *server) current() (string, error) {
	target, err := os.Readlink(filepath.Join(s.root, "current"))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	return target, err
}
func target(r p.Ref) string {
	if r.Generation == "" {
		return ""
	}
	return filepath.Join("snapshots", r.Generation)
}
func (s *server) publish(r p.Ref) error {
	path := filepath.Join(s.root, "current")
	if r.Generation == "" {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	} else {
		temp := path + "." + r.ID
		// A prior process may have died between symlink and rename.
		if _, err := os.Lstat(temp); err == nil {
			link, err := os.Readlink(temp)
			if err != nil || link != target(r) {
				return p.ErrProtocol
			}
		} else if err = os.Symlink(target(r), temp); err != nil {
			return err
		}
		if err := os.Rename(temp, path); err != nil {
			return err
		}
	}
	return syncDir(s.root)
}
func (s *server) revert(j journal) error {
	// Attempt both even when one fails. Keep pending evidence if either is unproven.
	pointer := s.publish(j.Active)
	reader := s.expect("REVERT", "REVERTED", j.Pending)
	if pointer != nil || reader != nil {
		return p.ErrProtocol
	}
	return s.save(journal{Active: j.Active})
}
func (s *server) activate(old, next p.Ref) error {
	j := journal{Active: old, Pending: next}
	if err := s.save(j); err != nil {
		return err
	}
	if s.expect("PREPARE", "PREPARED", next) != nil || s.publish(next) != nil ||
		s.expect("ACTIVATE", "ACTIVE", next) != nil || s.expect("COMMIT", "COMMITTED", next) != nil {
		return errors.Join(p.ErrProtocol, s.revert(j))
	}
	if err := s.save(journal{Active: next}); err != nil {
		// Even a failed directory fsync after rename leaves an uncertain receipt.
		return errors.Join(err, s.revert(j))
	}
	return nil
}

// On restart reconcile a torn exchange before processing a retry. A STATUS
// response must identify the original transaction, not merely any live reader.
func (s *server) recover() (p.Ref, error) {
	if directory(filepath.Join(s.root, "snapshots"), false) != nil {
		return p.Ref{}, p.ErrProtocol
	}
	j, err := s.readJournal()
	if err != nil {
		return p.Ref{}, err
	}
	link, err := s.current()
	if err != nil {
		return p.Ref{}, err
	}
	if j.Active.Valid() && !s.intact(j.Active) {
		return p.Ref{}, p.ErrProtocol
	}
	if link != target(j.Active) && (!j.Pending.Valid() || link != target(j.Pending)) {
		return p.Ref{}, p.ErrProtocol
	}
	if !j.Pending.Valid() {
		if s.startup && j.Active.Valid() && s.expect("STATUS", "COMMITTED", j.Active) != nil {
			return p.Ref{}, p.ErrProtocol
		}
		s.startup = false
		return j.Active, nil
	}
	status, err := s.rpc("STATUS", j.Pending)
	if err != nil {
		return p.Ref{}, err
	}
	switch status.Status {
	case "COMMITTED":
		if !s.intact(j.Pending) || s.publish(j.Pending) != nil {
			return p.Ref{}, p.ErrProtocol
		}
		return j.Pending, s.save(journal{Active: j.Pending})
	case "PREPARED", "ACTIVE", "REVERTED", "UNKNOWN":
		return j.Active, s.revert(j)
	default:
		return p.Ref{}, p.ErrProtocol
	}
}
