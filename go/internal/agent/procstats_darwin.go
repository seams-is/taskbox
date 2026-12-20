//go:build darwin && cgo

package agent

/*
#include <libproc.h>
#include <sys/resource.h>
#include <mach/mach_time.h>
#include <unistd.h>

static int rusage_of(int pid, struct rusage_info_v4 *ri) {
	return proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)ri);
}
*/
import "C"

// proc_pid_rusage(pid, RUSAGE_INFO_V4): ri_phys_footprint is the counter task_info(TASK_VM_INFO).phys_footprint
// reads, ri_resident_size the RSS. Another process's needs no task port: XNU's proc_pid_rusage asks only that the
// caller's uid is the target's, and the only other process taskbox reads is Taskbox.app, as the same user.

func rusage(pid int) (ri C.struct_rusage_info_v4, ok bool) {
	if C.rusage_of(C.int(pid), &ri) != 0 {
		return ri, false
	}
	return ri, ri.ri_phys_footprint > 0
}

func ownMemory() (footprint, rss float64) {
	ri, ok := rusage(int(C.getpid()))
	if !ok {
		return 0, 0
	}
	return float64(ri.ri_phys_footprint), float64(ri.ri_resident_size)
}

// OtherStats is another process of this user's (Taskbox.app, by its socket connection's pid): its footprint, and
// its uptime from its start on mach_absolute_time's clock, which stops while the Mac sleeps.
func OtherStats(pid int) (AppFigures, bool) {
	if pid < 1 {
		return AppFigures{}, false
	}
	ri, ok := rusage(pid)
	if !ok {
		return AppFigures{}, false
	}
	var tb C.mach_timebase_info_data_t
	if C.mach_timebase_info(&tb) != 0 || tb.denom == 0 {
		return AppFigures{}, false
	}
	now := uint64(C.mach_absolute_time())
	start := uint64(ri.ri_proc_start_abstime)
	up := 0.0
	if now > start {
		up = float64((now-start)*uint64(tb.numer)/uint64(tb.denom)) / 1e9
	}
	return AppFigures{Footprint: float64(ri.ri_phys_footprint), Uptime: up}, true
}
