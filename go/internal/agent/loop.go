// Package agent is the background process's core in Go (src/shell/agent.ts and what it owns): this Mac's one
// engine model, loaded, stepped, saved and acted on, and the peer protocol around it.
package agent

import (
	"fmt"
	"runtime/debug"
	"sync"
)

// Loop is the agent's one thread of control, as the TypeScript event loop is: code that holds it runs alone, and
// lets go of it only to wait (Future.Wait), as an await does. What became ready first takes it first: a task
// started with Go, and a waiter whose future resolved, queue in the order they became ready. So everything the
// agent owns is touched by one goroutine at a time, with no lock of its own, and runs in the order TypeScript runs it.
type Loop struct {
	mu    sync.Mutex
	held  bool
	queue []chan struct{}
	// out counts blocking calls under way off the loop (Await): the loop isn't quiet while one is, as what it
	// waits on is this process's own work, not the outside world's.
	out int
	// Quiet, when set, is told each time the loop is let go with nothing waiting for it (the tests' harness:
	// test/go-agent.ts runs the test's world only while the agent waits on it).
	Quiet func()
	// Panicked is told of a task that panicked: logged as a bug, and the loop goes on, as an unhandled rejection
	// is logged and Bun goes on (service.ts keepRunning).
	Panicked func(why string)
}

// take queues ch for the loop, or hands it over now when nothing holds it. ch has room for one.
func (l *Loop) take(ch chan struct{}) {
	l.mu.Lock()
	if !l.held {
		l.held = true
		l.mu.Unlock()
		ch <- struct{}{}
		return
	}
	l.queue = append(l.queue, ch)
	l.mu.Unlock()
}

// let goes of the loop: to the next waiting, or to no one.
func (l *Loop) let() {
	l.mu.Lock()
	if len(l.queue) > 0 {
		ch := l.queue[0]
		l.queue = l.queue[1:]
		l.mu.Unlock()
		ch <- struct{}{}
		return
	}
	l.held = false
	quiet := l.Quiet
	if l.out > 0 {
		quiet = nil
	}
	l.mu.Unlock()
	if quiet != nil {
		quiet()
	}
}

// Yield lets everything queued on the loop before now run, then goes on, holding it again: an await of something
// already settled. Called holding the loop.
func (l *Loop) Yield() {
	ch := make(chan struct{}, 1)
	l.mu.Lock()
	l.queue = append(l.queue, ch)
	l.mu.Unlock()
	l.let()
	<-ch
}

// Idle is whether nothing holds the loop or waits for it.
func (l *Loop) Idle() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return !l.held && len(l.queue) == 0 && l.out == 0
}

// Go runs f on the loop once everything ready before it has had its turn: queueMicrotask, or a promise not awaited.
// Safe from any goroutine.
func (l *Loop) Go(f func()) {
	ch := make(chan struct{}, 1)
	l.take(ch)
	go func() {
		<-ch
		defer l.let()
		defer func() {
			if x := recover(); x != nil {
				if l.Panicked != nil {
					l.Panicked(fmt.Sprintf("%v\n%s", x, debug.Stack()))
					return
				}
				panic(x)
			}
		}()
		f()
	}()
}

// Run runs f on the loop and returns once it has: for a goroutine of its own (a socket's, an HTTP request's),
// never one that holds the loop.
func (l *Loop) Run(f func()) {
	done := make(chan struct{})
	l.Go(func() {
		defer close(done)
		f()
	})
	<-done
}

// Future is a value that comes later: a promise. Wait from the loop lets it go until the value comes; Resolve, from
// anywhere, queues each waiter for the loop at once, so nothing between the two finds the loop idle.
type Future[T any] struct {
	l       *Loop
	done    bool
	v       T
	waiters []chan struct{}
}

func NewFuture[T any](l *Loop) *Future[T] { return &Future[T]{l: l} }

// Resolved is a future that has its value already.
func Resolved[T any](l *Loop, v T) *Future[T] { return &Future[T]{l: l, done: true, v: v} }

// Resolve gives the future its value; a second Resolve changes nothing.
func (f *Future[T]) Resolve(v T) { f.resolve(v, false) }

// resolve gives the value, queueing each waiter in the same hold of the lock; out: an Await's call ended with it,
// so the loop is never seen quiet between the two.
func (f *Future[T]) resolve(v T, out bool) {
	l := f.l
	l.mu.Lock()
	if out {
		l.out--
	}
	if f.done {
		l.mu.Unlock()
		return
	}
	f.done, f.v = true, v
	ws := f.waiters
	f.waiters = nil
	var now chan struct{}
	for _, ch := range ws {
		if !l.held {
			l.held, now = true, ch
		} else {
			l.queue = append(l.queue, ch)
		}
	}
	quiet := l.Quiet
	idle := !l.held && len(l.queue) == 0 && l.out == 0
	l.mu.Unlock()
	if now != nil {
		now <- struct{}{}
	} else if out && idle && quiet != nil {
		quiet()
	}
}

// Done is whether it has its value.
func (f *Future[T]) Done() bool {
	f.l.mu.Lock()
	defer f.l.mu.Unlock()
	return f.done
}

// Wait, holding the loop, gives the value: at once if it has come, else once it comes, the loop let go meanwhile.
func (f *Future[T]) Wait() T {
	f.l.mu.Lock()
	if f.done {
		v := f.v
		f.l.mu.Unlock()
		return v
	}
	ch := make(chan struct{}, 1)
	f.waiters = append(f.waiters, ch)
	f.l.mu.Unlock()
	f.l.let()
	<-ch
	return f.v
}

// Await runs a blocking call off the loop and waits for it holding the loop: what an await of I/O is.
func Await[T any](l *Loop, f func() T) T {
	fut := NewFuture[T](l)
	l.mu.Lock()
	l.out++
	l.mu.Unlock()
	go func() { fut.resolve(f(), true) }()
	return fut.Wait()
}

// Spawn starts f on the loop and gives its result as a future: an async function called and not awaited yet.
func Spawn[T any](l *Loop, f func() T) *Future[T] {
	fut := NewFuture[T](l)
	l.Go(func() { fut.Resolve(f()) })
	return fut
}

// All waits for every future, holding the loop: Promise.all.
func All[T any](fs []*Future[T]) []T {
	out := make([]T, len(fs))
	for i, f := range fs {
		out[i] = f.Wait()
	}
	return out
}

// Outside runs a blocking call off the loop and waits for it holding the loop, as Await does, but for what waits
// on the outside world (a socket's or a request's bytes): the loop counts as quiet meanwhile.
func Outside[T any](l *Loop, f func() T) T {
	fut := NewFuture[T](l)
	go func() { fut.Resolve(f()) }()
	return fut.Wait()
}
