package agent

import (
	"fmt"
	"math"
	"time"
)

// Clock is the one way the agent reads the time or waits on it (clock.ts): the real one, or in a test the fake clock
// the test moves (test/go-agent.ts). After calls f once, from a goroutine of its own, unless cancelled first.
type Clock interface {
	Now() int64
	After(ms int64, f func()) (cancel func())
}

// RealClock is the wall clock and Go's timers.
type RealClock struct{}

func (RealClock) Now() int64 { return time.Now().UnixMilli() }
func (RealClock) After(ms int64, f func()) func() {
	t := time.AfterFunc(time.Duration(max(ms, 0))*time.Millisecond, f)
	return func() { t.Stop() }
}

// After runs f on the loop after ms, unless cancelled first: a cancel that comes once it is queued still stops it.
func (l *Loop) After(c Clock, ms int64, f func()) (cancel func()) {
	off := false
	stop := c.After(ms, func() {
		l.Go(func() {
			if !off {
				f()
			}
		})
	})
	return func() { off = true; stop() }
}

// Sleep is a future that comes after ms; cancel brings it at once (clock.ts sleep's signal).
func Sleep(l *Loop, c Clock, ms int64) (f *Future[struct{}], cancel func()) {
	f = NewFuture[struct{}](l)
	stop := c.After(ms, func() { f.Resolve(struct{}{}) })
	return f, func() { stop(); f.Resolve(struct{}{}) }
}

// Within waits for f at most ms: its value and true, or false once ms passed first (clock.ts within).
func Within[T any](l *Loop, c Clock, f *Future[T], ms int64) (T, bool) {
	type got struct {
		v  T
		ok bool
	}
	race := NewFuture[got](l)
	stop := c.After(ms, func() { race.Resolve(got{}) })
	l.Go(func() {
		v := f.Wait()
		race.Resolve(got{v, true})
	})
	r := race.Wait()
	stop()
	return r.v, r.ok
}

// Ticker is the process's one timer for its periodic work (clock.ts Ticker): each job runs every its ms on a grid of
// beats from when the ticker was made, so jobs share a wakeup, and the timer is armed only for the next job due. A
// Mac that slept runs each job once when it wakes; a clock set back never stalls a job.
type Ticker struct {
	l       *Loop
	c       Clock
	beat    int64
	origin  int64
	jobs    []*tick
	disarm  func()
	Wakeups int // the timer's firings: taskbox's own count (bench.test.ts)
}

type tick struct {
	every, due int64
	f          func()
	gone       bool
}

func NewTicker(l *Loop, c Clock, beat int64) *Ticker {
	return &Ticker{l: l, c: c, beat: beat, origin: c.Now()}
}

// Every runs f on the loop every ms, a whole number of beats; anything else is a bug.
func (t *Ticker) Every(ms int64, f func()) (stop func()) {
	if ms < t.beat || ms%t.beat != 0 {
		// not copy: a programming error in taskbox's own code, caught by its tests
		panic(fmt.Sprintf("a ticker job runs every whole number of %d ms beats, not %d", t.beat, ms))
	}
	j := &tick{every: ms, due: t.onGrid(t.c.Now() + ms), f: f}
	t.jobs = append(t.jobs, j)
	t.arm()
	return func() {
		if j.gone {
			return
		}
		j.gone = true
		for i, x := range t.jobs {
			if x == j {
				t.jobs = append(t.jobs[:i:i], t.jobs[i+1:]...)
				break
			}
		}
		t.arm()
	}
}

func (t *Ticker) onGrid(at int64) int64 {
	n := math.Round(float64(at-t.origin) / float64(t.beat))
	return t.origin + int64(math.Max(1, n))*t.beat
}

func (t *Ticker) arm() {
	if t.disarm != nil {
		t.disarm()
		t.disarm = nil
	}
	if len(t.jobs) == 0 {
		return
	}
	next, most := int64(math.MaxInt64), int64(math.MaxInt64)
	for _, j := range t.jobs {
		next, most = min(next, j.due), min(most, j.every)
	}
	t.disarm = t.l.After(t.c, min(most, max(0, next-t.c.Now())), t.fire)
}

func (t *Ticker) fire() {
	t.disarm = nil
	t.Wakeups++
	now := t.c.Now()
	var due []*tick
	for _, j := range t.jobs {
		if j.due <= now || j.due-now > j.every {
			due = append(due, j)
		}
	}
	for _, j := range due {
		if j.due > now {
			j.due = now // the clock was set back
		}
		for j.due <= now {
			j.due += j.every
		}
	}
	t.arm()
	for _, j := range due {
		if !j.gone {
			j.f()
		}
	}
}
