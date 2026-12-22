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

// T12 uses a different response envelope than the upstream transfer protocol.
type pair struct {
	Generation string `json:"generation"`
	SHA        string `json:"sha256"`
}

func image(r p.Ref) *pair {
	if !r.Valid() {
		return nil
	}
	return &pair{r.Generation, r.SHA}
}
func (a *pair) matches(r p.Ref) bool {
	b := image(r)
	return a == b || (a != nil && b != nil && *a == *b)
}

type response struct {
	OK     bool   `json:"ok"`
	ID     string `json:"id"`
	Status string `json:"status"`
	Code   string `json:"code,omitempty"`
	Phase  string `json:"journal_state,omitempty"`
	Active *pair  `json:"active"`
	Staged *pair  `json:"staged"`
	pair
}

func (s *server) rpc(op string, r p.Ref) (response, error) {
	timeout := 5 * time.Second
	if op == "PREPARE" {
		timeout = 20 * time.Second
	}
	c, err := p.Dial(s.reloadSock, s.uid, time.Now().Add(timeout))
	if err != nil {
		return response{}, err
	}
	defer c.Close()
	q := request{Ref: r, Op: op, Token: s.reloadToken}
	if op == "PREPARE" {
		q.Path = filepath.Join(s.generation(r.Generation), "vault.sqlite")
	}
	if op == "STATUS" {
		err = p.Write(c, map[string]string{"op": op, "id": r.ID, "token": q.Token})
	} else {
		err = p.Write(c, q)
	}
	if err != nil {
		return response{}, err
	}
	var reply response
	var data json.RawMessage
	var fields map[string]json.RawMessage
	if p.Read(c, &data) != nil || json.Unmarshal(data, &fields) != nil {
		return response{}, p.ErrProtocol
	}
	if json.Unmarshal(data, &reply) != nil || fields["id"] == nil || fields["ok"] == nil || fields["status"] == nil || !reply.OK || reply.ID != r.ID || reply.Code != "" {
		return response{}, p.ErrProtocol
	}
	if op == "STATUS" {
		if len(fields) != 6 || fields["journal_state"] == nil || reply.Status != "OK" || fields["active"] == nil || fields["staged"] == nil || reply.Phase == "" {
			return response{}, p.ErrProtocol
		}
	} else if len(fields) != 5 || fields["generation"] == nil || fields["sha256"] == nil || (op != "REVERT" && !reply.pair.matches(r)) {
		return response{}, p.ErrProtocol
	}
	if op == "REVERT" && reply.pair == (pair{}) && (string(fields["generation"]) != "null" || string(fields["sha256"]) != "null") {
		return response{}, p.ErrProtocol
	}
	return reply, nil
}
func (s *server) expect(op, status string, r p.Ref) error {
	reply, err := s.rpc(op, r)
	if op == "STATUS" && err == nil && (reply.Phase == "COMMITTED" || reply.Phase == "REVERTED") && reply.Active.matches(r) && reply.Staged == nil {
		return nil
	}
	if err != nil || op == "STATUS" || reply.Status != status {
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
	reply, err := s.rpc("REVERT", j.Pending)
	restored := reply.pair == (pair{}) && !j.Active.Valid() || reply.pair.matches(j.Active)
	if pointer != nil || err != nil || reply.Status != "REVERTED" || !restored {
		return p.ErrProtocol
	}
	return s.save(journal{Active: j.Active})
}
func (s *server) activate(old, next p.Ref) error {
	j := journal{Active: old, Pending: next}
	if err := s.save(j); err != nil {
		return err
	}
	if s.expect("PREPARE", "PREPARED", next) != nil || s.publish(next) != nil || s.expect("ACTIVATE", "ACTIVE", next) != nil {
		return errors.Join(p.ErrProtocol, s.revert(j))
	}
	// COMMIT is irreversible. Lost replies must not roll back the pointer.
	if s.expect("COMMIT", "COMMITTED", next) != nil {
		_, err := s.recover()
		return errors.Join(p.ErrProtocol, err)
	}
	return s.save(journal{Active: next})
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
	switch {
	case status.Phase == "COMMITTED" && status.Active.matches(j.Pending) && status.Staged == nil:
		if !s.intact(j.Pending) || s.publish(j.Pending) != nil {
			return p.Ref{}, p.ErrProtocol
		}
		return j.Pending, s.save(journal{Active: j.Pending})
	case (status.Phase == "COMMITTED" || status.Phase == "REVERTED") && status.Active.matches(j.Active) && status.Staged == nil:
		if s.publish(j.Active) != nil {
			return p.Ref{}, p.ErrProtocol
		}
		return j.Active, s.save(journal{Active: j.Active})
	case status.Phase == "PREPARED" && status.Staged.matches(j.Pending) && status.Active.matches(j.Active), status.Phase == "ACTIVE" && status.Active.matches(j.Pending) && status.Staged == nil:
		return j.Active, s.revert(j)
	default:
		return p.Ref{}, p.ErrProtocol
	}
}
