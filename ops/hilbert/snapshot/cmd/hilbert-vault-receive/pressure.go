package main

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

var errPressure = errors.New("memory pressure")

type counters struct{ high, oom uint64 }
type monitor struct {
	previous map[string]counters
	pause    time.Duration
	meminfo  string
	lowSince time.Time
}

func newMonitor(dirs ...string) *monitor {
	m := &monitor{previous: map[string]counters{}, pause: 250 * time.Millisecond}
	for _, d := range dirs {
		m.previous[d] = counters{}
	}
	return m
}
func number(dir, name string) (uint64, error) {
	b, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return 0, err
	}
	return strconv.ParseUint(strings.TrimSpace(string(b)), 10, 64)
}
func sample(dir string) (counters, bool, error) {
	high, err := number(dir, "memory.high")
	if err != nil || high == 0 || high > 64<<20 {
		return counters{}, false, errPressure
	}
	current, err := number(dir, "memory.current")
	if err != nil {
		return counters{}, false, err
	}
	data, err := os.ReadFile(filepath.Join(dir, "memory.events"))
	if err != nil {
		return counters{}, false, err
	}
	fields := strings.Fields(string(data))
	values := map[string]uint64{}
	for i := 0; i+1 < len(fields); i += 2 {
		values[fields[i]], err = strconv.ParseUint(fields[i+1], 10, 64)
		if err != nil {
			return counters{}, false, err
		}
	}
	h, ok := values["high"]
	oom, ok2 := values["oom"]
	if !ok || !ok2 {
		return counters{}, false, errPressure
	}
	return counters{h, oom + values["oom_kill"]}, current >= high, nil
}

// Enforce the host reserve as well as the two cgroup limits. Never wait for
// the grace period below the emergency floor.
func (m *monitor) hostPressure() bool {
	if m.meminfo == "" {
		return false
	}
	data, err := os.ReadFile(m.meminfo)
	if err != nil {
		return true
	}
	for line := range strings.Lines(string(data)) {
		if !strings.HasPrefix(line, "MemAvailable:") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 3 || fields[2] != "kB" {
			return true
		}
		kb, err := strconv.ParseUint(fields[1], 10, 64)
		if err != nil || kb < 512*1024 {
			return true
		}
		if kb >= 768*1024 {
			m.lowSince = time.Time{}
			return false
		}
		if m.lowSince.IsZero() {
			m.lowSince = time.Now()
		}
		return time.Since(m.lowSince) >= time.Minute
	}
	return true
}

// The first sample establishes the baseline, not an alarm for historical OOMs.
func (m *monitor) check(first bool) error {
	for attempt := 0; attempt <= 8; attempt++ {
		if m.hostPressure() {
			return errPressure
		}
		busy := false
		for dir, last := range m.previous {
			now, above, err := sample(dir)
			if err != nil {
				return errPressure
			}
			m.previous[dir] = now
			if !first && now.oom > last.oom {
				return errPressure
			}
			busy = busy || above || (!first && now.high > last.high)
		}
		if !busy {
			return nil
		}
		if attempt == 8 {
			break
		}
		first = false
		time.Sleep(m.pause)
	}
	return errPressure
}
func serviceMonitor() (*monitor, error) {
	data, err := os.ReadFile("/proc/self/cgroup")
	if err != nil {
		return nil, err
	}
	path, ok := strings.CutPrefix(strings.TrimSpace(string(data)), "0::/")
	dir := filepath.Join("/sys/fs/cgroup", path)
	slice := filepath.Dir(dir)
	if !ok || filepath.Base(slice) != "vault-transfer.slice" {
		return nil, errPressure
	}
	m := newMonitor(dir, slice)
	m.meminfo = "/proc/meminfo"
	return m, nil
}
