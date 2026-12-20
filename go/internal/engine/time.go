package engine

import (
	"math"
	"regexp"
	"strconv"
	"strings"
)

// Every time the engine judges by, in milliseconds. Time is always passed in; the engine never reads a clock.
const (
	S = 1000
	M = 60 * S
	H = 60 * M
	D = 24 * H

	READ_EVERY_MS         = 15 * S
	LOG_WAIT_MS           = 8 * S
	STALE_MS              = 40 * S
	LOST_MS               = 3 * M
	CODE_MS               = 5 * M
	ENDING_MS             = 15 * M
	NO_ROOM_MS            = 15 * S
	NO_ROOM_MAX_MS        = 2 * M
	START_MS              = 45 * M
	RUN_LEASE_MS          = 3 * M
	JOB_MAX_MS            = 24 * H
	BEAT_GRACE_MS         = 5 * M
	RESTARTS_TO_REPORT    = 3
	RESTARTS_WINDOW_MS    = 6 * H
	SKEW_MS               = 5 * M
	CONNECT_WAIT_MS       = 10 * M
	CONNECT_MS            = CONNECT_WAIT_MS + M
	CONNECT_CHECK_MS      = 2 * M
	SERVICE_DEFAULT_MS    = 1 * H
	SERVICE_MIN_MS        = 1 * M
	SERVICE_MAX_MS        = 24 * H
	SERVICE_START_MS      = 5 * M
	SERVICE_CHECK_MS      = 2 * M
	SERVICE_CLOSING_MS    = 5 * M
	KEPT_MS               = 30 * D
	KEPT_MAX              = 5000
	FILES_KEPT_MS         = 7 * D
	PRIVATE_FILES_KEPT_MS = 24 * H
	MACOS_VM_LIMIT        = 2
	// PROTOCOL is the protocol this engine speaks: its own and the one before, back to 2.
	PROTOCOL = 2
)

// What VMs never budget of a Mac's RAM, in GB: a quarter of it, and at least 4.
func hostReserveGB(ramGB float64) float64 { return math.Max(4, math.Ceil(ramGB/4)) }
func vmBudgetGB(ramGB float64) float64    { return math.Max(0, ramGB-hostReserveGB(ramGB)) }

func Compatible(a, b int64) bool { return a >= 2 && b >= 2 && abs(a-b) <= 1 }

func abs(x int64) int64 {
	if x < 0 {
		return -x
	}
	return x
}

var digits = regexp.MustCompile(`^\d+$`)

// CmpVersion orders versions: "4.10.0" > "4.9.2"; a pre-release sorts before its release.
func CmpVersion(a, b string) int {
	parse := func(v string) ([]float64, string, bool) {
		v = strings.TrimPrefix(v, "v")
		core, pre, has := strings.Cut(v, "-")
		if has {
			pre, _, _ = strings.Cut(pre, "-")
		}
		var nums []float64
		for _, n := range strings.Split(core, ".") {
			nums = append(nums, jsNumber(n))
		}
		return nums, pre, has
	}
	x, xp, xh := parse(a)
	y, yp, yh := parse(b)
	for i := 0; i < max(len(x), len(y)); i++ {
		var p, q float64
		if i < len(x) {
			p = x[i]
		}
		if i < len(y) {
			q = y[i]
		}
		if d := p - q; d != 0 {
			return sign(d)
		}
	}
	if xh == yh && xp == yp {
		return 0
	}
	if !xh {
		return 1
	}
	if !yh {
		return -1
	}
	a1, b1 := strings.Split(xp, "."), strings.Split(yp, ".")
	for i := 0; i < max(len(a1), len(b1)); i++ {
		if i >= len(a1) {
			return -1
		}
		if i >= len(b1) {
			return 1
		}
		p, q := a1[i], b1[i]
		if p == q {
			continue
		}
		n, m := digits.MatchString(p), digits.MatchString(q)
		if n && m {
			pf, _ := strconv.ParseFloat(p, 64)
			qf, _ := strconv.ParseFloat(q, 64)
			return sign(pf - qf)
		}
		if n != m {
			if n {
				return -1
			}
			return 1
		}
		if p < q {
			return -1
		}
		return 1
	}
	return 0
}

// jsNumber is Number(s) || 0 for a version part that isn't plain digits.
func jsNumber(s string) float64 {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(f) {
		return 0
	}
	return f
}

func sign(d float64) int {
	switch {
	case d > 0:
		return 1
	case d < 0:
		return -1
	}
	return 0
}
