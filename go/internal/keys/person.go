package keys

import (
	"path/filepath"
	"strings"
	"sync"

	"github.com/seams-is/taskbox/go/internal/app"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/peer"
	"github.com/seams-is/taskbox/go/internal/run"
)

// PersonAnswer is this Mac's person key as the app at app prints it (Taskbox --person-key): its line, and Changed
// when it isn't the key pinned for this Mac, which the person must accept in the app first. HandoverLine is the
// app's second line as it printed it ("" for none), which says what became of the key from before rc.6 while its
// handover isn't done: agent.HandoverOf reads it.
type PersonAnswer struct {
	Key          string
	Changed      bool
	HandoverLine string
}

// AppPersonKey asks app for this Mac's person key; nil when the app can't say. No file is read for it: a key put in
// this account's files is never taken. app is the one the running engine is inside, and a release checks its
// signature right before it runs it: an app that isn't Taskbox signed by taskbox's team is never asked. log may be nil.
func AppPersonKey(r run.Runner, appPath, home string, trust app.Trust, log func(string)) *PersonAnswer {
	if why := app.Problem(r, appPath, trust); why != "" {
		if log != nil {
			log(copy.Say("key.app-unsigned", "app", appPath, "why", why))
		}
		return nil
	}
	res, err := r([]string{filepath.Join(appPath, "Contents", "MacOS", "Taskbox"), PersonArg}, run.Options{LimitMs: 30_000, MaxBytes: 4_000, Env: map[string]string{"HOME": home}})
	var lines []string
	if err == nil && res.Ok() {
		lines = strings.Split(strings.TrimSpace(res.Stdout), "\n")
	}
	var w []string
	if len(lines) > 0 {
		w = strings.Fields(lines[0])
	}
	changed := len(w) > 0 && w[0] == "changed"
	from, to := 0, 2
	if changed {
		from, to = 1, 3
	}
	key := strings.Join(w[min(from, len(w)):min(to, len(w))], " ")
	if peer.SkKeyProblem(key) != "" {
		return nil
	}
	a := &PersonAnswer{Key: key, Changed: changed}
	if len(lines) > 1 {
		a.HandoverLine = lines[1]
	}
	return a
}

// PersonEveryMs: the person key is read again only while it may change (there is none yet, it is changed, or its
// handover is due), at most once a minute: each read runs the app. A read the app asks for (recheck, after the
// person accepts a key or hands one over) goes at once.
const PersonEveryMs = 60_000

// PersonReader is this Mac's person key as the app last said it. Safe for concurrent use.
type PersonReader struct {
	read  func() *PersonAnswer
	clock func() int64
	every int64

	mu      sync.Mutex
	now     *PersonAnswer
	reading chan struct{} // open while a read runs
	last    int64
	readAny bool
}

// NewPersonReader reads with read, at most once each every ms by clock (0: PersonEveryMs).
func NewPersonReader(read func() *PersonAnswer, clock func() int64, every int64) *PersonReader {
	if every == 0 {
		every = PersonEveryMs
	}
	return &PersonReader{read: read, clock: clock, every: every}
}

// Now is the key as last read; nil when there is none, or none was read yet.
func (r *PersonReader) Now() *PersonAnswer {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.now
}

// Again starts a read, unless one runs (its end is returned) or one started less than every ago (unless force); the
// channel closes when it is done. The read runs on its own goroutine: callers wait only if they receive.
func (r *PersonReader) Again(force bool) <-chan struct{} {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.reading != nil {
		return r.reading
	}
	if !force && r.readAny && r.clock()-r.last < r.every {
		done := make(chan struct{})
		close(done)
		return done
	}
	r.last, r.readAny = r.clock(), true
	done := make(chan struct{})
	r.reading = done
	go func() {
		k := r.read()
		r.mu.Lock()
		r.now, r.reading = k, nil
		r.mu.Unlock()
		close(done)
	}()
	return done
}

// PersonFailing is what the person key adds to a turn's facts: what it shows (a changed key, a handover due while a
// Mac is paired: signing), and a read again while either lasts, which the reader keeps to once a minute.
func PersonFailing(r *PersonReader, signing bool) []string {
	now := r.Now()
	changed := now != nil && now.Changed
	if changed || signing {
		r.Again(false)
	}
	out := []string{}
	if changed {
		out = append(out, "person-key")
	}
	if signing {
		out = append(out, "person-handover")
	}
	return out
}
