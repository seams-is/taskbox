//go:build !(darwin && cgo)

package agent

// Without macOS's proc_pid_rusage there is no footprint: RSS stands for it (read from /proc where there is one).
func ownMemory() (footprint, rss float64) { return 0, 0 }

// OtherStats reads nothing here.
func OtherStats(pid int) (AppFigures, bool) { return AppFigures{}, false }
