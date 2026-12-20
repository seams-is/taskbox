// Package shell is the CLI's side of this Mac, ported from src/shell (socket.ts, source.ts, launchagent.ts,
// placement.ts, store.ts, run.ts, bin.ts): the local socket to the background process, a job's code packed and its
// outputs unpacked with Apple's git and tar, and Taskbox.app opened to start it.
package shell

import (
	"bufio"
	"errors"
	"net"
	"os"
	"syscall"

	"github.com/seams-is/taskbox/go/internal/cli"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
)

// The socket speaks what socket.ts does: one JSON line in, JSON lines out, and an upload's bytes after its line.

// errCutOff: the connection closed before a whole answer line came: taskbox answered, but not all of it.
var errCutOff = errors.New(copy.Say("socket.cut-off"))

// notAnswering: nothing listens on the socket, so taskbox isn't running here. Anything else is a bug.
func notAnswering(err error) bool {
	return errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED)
}

// Failed is the answer the CLI takes for a request that got none: stopped while nothing listens, else a bug.
func Failed(err error) cli.Reply {
	if notAnswering(err) {
		return cli.ReplyFrom(js.Obj{{K: "ok", V: false}, {K: "stopped", V: true}, {K: "why", V: cli.NotRunning()}})
	}
	return cli.ReplyFrom(js.Obj{{K: "ok", V: false}, {K: "why", V: copy.Say("bin.broke-off", "why", err.Error())}})
}

func dial(path string) (net.Conn, error) {
	return net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
}

func line(req js.Obj) []byte { return append(js.Marshal(req), '\n') }

// Request sends one request; every answer line goes to onLine until the agent ends the connection or onLine says
// stop. An answer line that isn't JSON is refused where it's read, as a broken answer.
func Request(path string, req js.Obj, onLine func(cli.Reply) bool) error {
	c, err := dial(path)
	if err != nil {
		return err
	}
	defer c.Close()
	if _, err := c.Write(line(req)); err != nil {
		return err
	}
	r := bufio.NewReader(c)
	for {
		l, err := r.ReadBytes('\n')
		if err != nil {
			return nil // closed: what came after the last newline isn't a line, and is dropped, as request() drops it
		}
		v, perr := cli.ReplyOf(l[:len(l)-1])
		if perr != nil {
			onLine(cli.ReplyFrom(js.Obj{{K: "ok", V: false}, {K: "why", V: copy.Say("bin.broke-off", "why", copy.Say("socket.not-json"))}}))
			return nil
		}
		if !onLine(v) {
			return nil
		}
	}
}

// Ask is one request and its first answer.
func Ask(path string, req js.Obj) cli.Reply {
	var got *cli.Reply
	err := Request(path, req, func(v cli.Reply) bool { got = &v; return false })
	if err != nil {
		return Failed(err)
	}
	if got == nil {
		return Failed(errCutOff)
	}
	return *got
}

// Send is one request with a file's bytes after it, read as a stream; the first answer. The answer can come
// before the last byte goes (a refused upload: too big, a wrong hash), and the agent may close then: writing stops.
func Send(path string, req js.Obj, file string) cli.Reply {
	c, err := dial(path)
	if err != nil {
		return Failed(err)
	}
	defer c.Close()
	answered := make(chan struct{})
	go func() {
		defer func() { recover() }()
		if _, err := c.Write(line(req)); err != nil {
			return
		}
		f, err := os.Open(file)
		if err != nil {
			c.(*net.UnixConn).CloseWrite()
			return
		}
		defer f.Close()
		buf := make([]byte, 64*1024)
		for {
			select {
			case <-answered:
				return
			default:
			}
			n, rerr := f.Read(buf)
			if n > 0 {
				if _, werr := c.Write(buf[:n]); werr != nil {
					return
				}
			}
			if rerr != nil {
				return
			}
		}
	}()
	l, err := bufio.NewReader(c).ReadBytes('\n')
	close(answered)
	if err != nil {
		return Failed(errCutOff)
	}
	v, perr := cli.ReplyOf(l[:len(l)-1])
	if perr != nil {
		return cli.ReplyFrom(js.Obj{{K: "ok", V: false}, {K: "why", V: copy.Say("bin.broke-off", "why", copy.Say("socket.not-json"))}})
	}
	return v
}

// Answers is whether the background process answers req at all, as taskbox start waits for it.
func Answers(path string, req js.Obj) bool {
	got := false
	err := Request(path, req, func(cli.Reply) bool { got = true; return false })
	return err == nil && got
}
