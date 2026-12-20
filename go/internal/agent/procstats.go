package agent

import (
	"os"
	"regexp"
	"strconv"
	"syscall"
	"time"
)

// This process's own memory, CPU and uptime, and Taskbox.app's memory and uptime, read in process (procstats.ts).
// Memory is what Activity Monitor's Memory column shows: phys_footprint on macOS, RSS elsewhere.

// ProcStats is a process's figures: footprint in bytes (macOS only; 0 unread), RSS, CPU seconds, uptime seconds.
type ProcStats struct {
	Footprint float64 `json:"footprint,omitempty"`
	RSS       float64 `json:"rss"`
	CPU       CPU     `json:"cpu"`
	Uptime    float64 `json:"uptime"`
}

type CPU struct {
	User   float64 `json:"user"`
	System float64 `json:"system"`
}

// AppFigures is Taskbox.app's memory and uptime, read by its pid.
type AppFigures struct {
	Footprint float64 `json:"footprint"`
	Uptime    float64 `json:"uptime"`
}

var started = time.Now()

// MemoryOf is what process.memory.usage reports: the footprint where macOS gives it, RSS otherwise.
func MemoryOf(s ProcStats) float64 {
	if s.Footprint > 0 {
		return s.Footprint
	}
	return s.RSS
}

var vmRssRe = regexp.MustCompile(`(?m)^VmRSS:\s+(\d+)\s+kB$`)

// VMRss reads /proc/self/status's "VmRSS:   12345 kB", in bytes.
func VMRss(text string) (float64, bool) {
	m := vmRssRe.FindStringSubmatch(text)
	if m == nil {
		return 0, false
	}
	n, _ := strconv.ParseFloat(m[1], 64)
	return n * 1024, true
}

// ReadStats reads this process's figures.
func ReadStats() ProcStats {
	var ru syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	tv := func(t syscall.Timeval) float64 { return float64(t.Sec) + float64(t.Usec)/1e6 }
	s := ProcStats{CPU: CPU{User: tv(ru.Utime), System: tv(ru.Stime)}, Uptime: time.Since(started).Seconds()}
	fp, rss := ownMemory()
	s.Footprint, s.RSS = fp, rss
	if b, err := os.ReadFile("/proc/self/status"); err == nil {
		if n, ok := VMRss(string(b)); ok {
			s.RSS = n
		}
	}
	return s
}
