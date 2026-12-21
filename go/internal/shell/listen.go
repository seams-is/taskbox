//go:build darwin

package shell

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/security"
)

// The local socket's listening side (socket.ts listen): the CLI and Taskbox.app talk to the background process
// here. Only the same user gets in: the socket sits in a 0700 folder, and each connection's peer credentials must
// show this process's own uid, or it is closed unanswered. A request only Taskbox.app sends (Gate) is taken only
// from Taskbox.app, by the code signature of the process that connected (its audit token, read as it connects:
// go/internal/security). One JSON line in, JSON lines out; an upload's bytes follow its line (Take).

const (
	LineMax    = 512 * 1024       // a request line: past it, the connection is closed
	OutboxMax  = 64 * 1024 * 1024 // answers waiting for the socket: a watcher that stops reading past this is dropped
	SunPathMax = 103              // sockaddr_un's sun_path on macOS, less its NUL
)

// Req is one request line: always a JSON object.
type Req map[string]json.RawMessage

// Str is a key's value when it is a string, else "".
func (r Req) Str(k string) string {
	var s string
	if v, ok := r[k]; ok && len(v) > 0 && v[0] == '"' && json.Unmarshal(v, &s) == nil {
		return s
	}
	return ""
}

// Gate is the requests only Taskbox.app sends (Needs), and who may send them: Check says why the process that
// connected, by its audit token, isn't Taskbox.app, or nil when it is (security.CallerCheck).
type Gate struct {
	Needs func(Req) bool
	Check func(token []byte) error
}

// Peer is the process that connected, where something listens with a Gate: its pid, whether it is Taskbox.app
// (the Gate's check, run once a connection), and whether it has gone (a request that waits stops there).
type Peer struct {
	Pid    int
	App    func() bool
	Closed func() bool
}

// Handler answers a request on c. It may block (a request that waits), answering with c.Write and c.End from here
// or from goroutines it starts. It returns what to call when the connection closes, for a stream (watch), or nil.
type Handler func(req Req, c *Conn) (onClose func())

// Log is how the listener says what it refused: a line and its level.
type Log func(line, level string)

// Conn is one connection, as a handler sees it.
type Conn struct {
	uc     *net.UnixConn
	r      *bufio.Reader
	peer   *Peer
	closed atomic.Bool
	taken  atomic.Bool
	eof    chan struct{}

	mu     sync.Mutex
	wake   *sync.Cond
	out    [][]byte
	queued int
	ending bool
}

// Write queues one answer line. Past OutboxMax waiting, the connection is dropped.
func (c *Conn) Write(v any) {
	if c.closed.Load() {
		return
	}
	b := append(js.Marshal(v), '\n')
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ending {
		return
	}
	c.out = append(c.out, b)
	c.queued += len(b)
	if c.queued > OutboxMax {
		c.out, c.ending = nil, true
	}
	c.wake.Signal()
}

// End closes the connection once what is queued has gone.
func (c *Conn) End() {
	c.mu.Lock()
	c.ending = true
	c.wake.Signal()
	c.mu.Unlock()
}

// Take is every byte after the request's line, as it comes: an upload. Whoever takes it reads it; the connection
// counts as closed once that reader ends.
func (c *Conn) Take() io.Reader {
	c.taken.Store(true)
	return &taken{c: c}
}

type taken struct{ c *Conn }

func (t *taken) Read(p []byte) (int, error) {
	n, err := t.c.r.Read(p)
	if err != nil {
		t.c.gone()
	}
	return n, err
}

// Peer is who connected, or nil where nothing listens with a Gate.
func (c *Conn) Peer() *Peer { return c.peer }

// Closed says whether the caller went away.
func (c *Conn) Closed() bool {
	if c.closed.Load() {
		return true
	}
	// Nobody may be reading now (a handler that waits): peek, without taking a byte.
	raw, err := c.uc.SyscallConn()
	if err != nil {
		return false
	}
	gone := false
	raw.Read(func(fd uintptr) bool {
		var b [1]byte
		n, _, err := syscall.Recvfrom(int(fd), b[:], syscall.MSG_PEEK|syscall.MSG_DONTWAIT)
		gone = n == 0 && err == nil
		return true
	})
	if gone {
		c.gone()
	}
	return gone
}

func (c *Conn) gone() {
	if c.closed.CompareAndSwap(false, true) {
		close(c.eof)
		c.mu.Lock()
		c.ending = true
		c.wake.Signal()
		c.mu.Unlock()
	}
}

// flush writes the queue in order, then closes once ending.
func (c *Conn) flush() {
	for {
		c.mu.Lock()
		for len(c.out) == 0 && !c.ending {
			c.wake.Wait()
		}
		if len(c.out) == 0 {
			c.mu.Unlock()
			c.uc.Close()
			c.gone()
			return
		}
		b := c.out[0]
		c.out = c.out[1:]
		c.mu.Unlock()
		_, err := c.uc.Write(b)
		c.mu.Lock()
		c.queued -= len(b)
		c.mu.Unlock()
		if err != nil {
			c.gone()
			c.uc.Close()
			return
		}
	}
}

// PeerUID is the uid at the other end of a connected Unix socket (getsockopt SOL_LOCAL LOCAL_PEERCRED, an
// xucred), or -1 if it can't be read.
func PeerUID(uc *net.UnixConn) int {
	raw, err := uc.SyscallConn()
	if err != nil {
		return -1
	}
	uid := -1
	raw.Control(func(fd uintptr) {
		var x struct {
			version uint32
			uid     uint32
			ngroups int16
			_       int16
			groups  [16]uint32
		}
		n := uint32(unsafe.Sizeof(x))
		const solLocal, localPeerCred, xucredVersion = 0, 1, 0
		_, _, e := syscall.Syscall6(syscall.SYS_GETSOCKOPT, fd, solLocal, localPeerCred, uintptr(unsafe.Pointer(&x)), uintptr(unsafe.Pointer(&n)), 0)
		if e == 0 && n == uint32(unsafe.Sizeof(x)) && x.version == xucredVersion {
			uid = int(x.uid)
		}
	})
	return uid
}

// PeerPid is the pid of the process at the other end, as the kernel kept it when it connected (LOCAL_PEERPID), or
// 0 if it can't be read.
func PeerPid(uc *net.UnixConn) int {
	raw, err := uc.SyscallConn()
	if err != nil {
		return 0
	}
	pid := 0
	raw.Control(func(fd uintptr) {
		const solLocal, localPeerPid = 0, 2
		if v, err := syscall.GetsockoptInt(int(fd), solLocal, localPeerPid); err == nil && v > 0 {
			pid = v
		}
	})
	return pid
}

// Server is the listening socket.
type Server struct {
	ln   *net.UnixListener
	path string
	wg   sync.WaitGroup

	mu      sync.Mutex
	open    map[*net.UnixConn]struct{}
	stopped bool
}

// Stop stops taking connections and closes those open, a watch's too (as Bun's server.stop(true)).
func (s *Server) Stop() {
	s.ln.Close()
	s.mu.Lock()
	s.stopped = true
	for uc := range s.open {
		uc.Close()
	}
	s.mu.Unlock()
}

// track holds uc open until it closes, or closes it now if the server stopped.
func (s *Server) track(uc *net.UnixConn) (untrack func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped {
		uc.Close()
	} else {
		s.open[uc] = struct{}{}
	}
	return func() {
		s.mu.Lock()
		delete(s.open, uc)
		s.mu.Unlock()
	}
}

// Listen listens at path for uid's connections. log: what it refused. gate: nil takes every request from uid.
func Listen(path string, uid int, handle Handler, log Log, gate *Gate) (*Server, error) {
	if len(path) > SunPathMax {
		return nil, errors.New(copy.Say("socket.path-long", "length", len(path), "max", SunPathMax, "path", path))
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return nil, err
	}
	if _, err := os.Lstat(path); err == nil {
		if err := os.Remove(path); err != nil {
			return nil, err
		}
	}
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	ln.SetUnlinkOnClose(false)
	if err := os.Chmod(path, 0o600); err != nil {
		ln.Close()
		return nil, err
	}
	s := &Server{ln: ln, path: path, open: map[*net.UnixConn]struct{}{}}
	go func() {
		for {
			uc, err := ln.AcceptUnix()
			if err != nil {
				if errors.Is(err, net.ErrClosed) {
					return
				}
				continue
			}
			go func() {
				defer s.track(uc)()
				serveConn(uc, uid, handle, log, gate)
			}()
		}
	}()
	return s, nil
}

func serveConn(uc *net.UnixConn, uid int, handle Handler, log Log, gate *Gate) {
	if who := PeerUID(uc); who != uid {
		w := any("unknown")
		if who >= 0 {
			w = who
		}
		log(copy.Say("socket.other-user", "uid", w), "warn")
		uc.Close()
		return
	}
	c := &Conn{uc: uc, r: bufio.NewReaderSize(uc, 64*1024), eof: make(chan struct{})}
	c.wake = sync.NewCond(&c.mu)
	var token []byte
	if gate != nil {
		// Read as it connects: the token names that process as it was then.
		token = security.PeerToken(uc)
	}
	pid := 0
	if gate != nil {
		pid = PeerPid(uc)
	}
	go c.flush()
	line, ok := readLine(c.r)
	if !ok {
		c.gone()
		return
	}
	var req Req
	if json.Unmarshal(line, &req) != nil || req == nil {
		c.Write(js.Obj{{K: "ok", V: false}, {K: "why", V: copy.Say("socket.not-json")}})
		c.End()
		return
	}
	// Checked once a connection; a check that fails to run refuses, as one that says no does.
	var once sync.Once
	var callerWhy error
	caller := func() error {
		once.Do(func() {
			defer func() {
				if x := recover(); x != nil {
					callerWhy = fmt.Errorf("%v", x)
				}
			}()
			callerWhy = gate.Check(token)
		})
		return callerWhy
	}
	if gate != nil && gate.Needs(req) {
		if why := caller(); why != nil {
			log(copy.Say("socket.not-taskbox-log", "op", js.String(req["op"]), "why", why.Error()), "warn")
			c.Write(js.Obj{{K: "ok", V: false}, {K: "why", V: copy.Say("socket.not-taskbox", "why", why.Error())}})
			c.End()
			return
		}
	}
	if gate != nil {
		c.peer = &Peer{Pid: pid, App: func() bool { return caller() == nil }, Closed: c.Closed}
	}
	onClose := handled(handle, req, c)
	if !c.taken.Load() {
		// Nothing more is read from a request but its close: bytes after it are dropped, as socket.ts drops them.
		go func() {
			io.Copy(io.Discard, c.r)
			c.gone()
		}()
	}
	<-c.eof
	if onClose != nil {
		onClose()
	}
}

// handled calls the handler; a handler that breaks answers with the bug, as socket.ts's catch does.
func handled(handle Handler, req Req, c *Conn) (onClose func()) {
	defer func() {
		if x := recover(); x != nil {
			c.Write(js.Obj{{K: "ok", V: false}, {K: "why", V: copy.Say("log.bug-plain", "why", fmt.Sprint(x))}})
			c.End()
			onClose = nil
		}
	}()
	return handle(req, c)
}

// readLine reads up to the first newline, at most LineMax bytes before it.
func readLine(r *bufio.Reader) ([]byte, bool) {
	var line []byte
	for {
		chunk, err := r.ReadSlice('\n')
		line = append(line, chunk...)
		if err == nil {
			return line[:len(line)-1], true
		}
		if !errors.Is(err, bufio.ErrBufferFull) || len(line) > LineMax {
			return nil, false
		}
	}
}
