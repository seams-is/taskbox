//go:build darwin

package shell

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/seams-is/taskbox/go/internal/cli"
	"github.com/seams-is/taskbox/go/internal/js"
)

// test/shell-wire.test.ts's local socket tests, ported to the Go listener, with the Go CLI's own client.

func sockDir(t *testing.T) string {
	d, err := os.MkdirTemp("/tmp", "tbs-") // a short path: sun_path is 104 bytes
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(d) })
	return d
}

type logged struct {
	mu    sync.Mutex
	lines []string
}

func (l *logged) log(line, level string) {
	l.mu.Lock()
	l.lines = append(l.lines, level+": "+line)
	l.mu.Unlock()
}

func TestTheSameUserGetsIn(t *testing.T) {
	dir := sockDir(t)
	path := filepath.Join(dir, "s", "agent.sock")
	srv, err := Listen(path, os.Getuid(), func(req Req, c *Conn) func() {
		c.Write(js.Obj{{K: "ok", V: true}, {K: "echo", V: req.Str("op")}})
		c.End()
		return nil
	}, (&logged{}).log, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Stop()
	d, _ := os.Stat(filepath.Join(dir, "s"))
	s, _ := os.Stat(path)
	if d.Mode().Perm() != 0o700 || s.Mode().Perm() != 0o600 {
		t.Errorf("modes %v %v", d.Mode(), s.Mode())
	}
	r := Ask(path, js.Obj{{K: "op", V: "view"}})
	if string(r.Raw) != `{"ok":true,"echo":"view"}` {
		t.Errorf("answer %s", r.Raw)
	}
}

func TestAnotherUIDIsClosedUnanswered(t *testing.T) {
	path := filepath.Join(sockDir(t), "agent.sock")
	l := &logged{}
	srv, err := Listen(path, os.Getuid()+1, func(Req, *Conn) func() { t.Error("answered another uid"); return nil }, l.log, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Stop()
	n := 0
	Request(path, js.Obj{{K: "op", V: "view"}}, func(cli.Reply) bool { n++; return true })
	if n != 0 {
		t.Errorf("%d answers", n)
	}
	time.Sleep(50 * time.Millisecond)
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.lines) != 1 || !strings.Contains(l.lines[0], "refused a local connection from uid") {
		t.Errorf("log %v", l.lines)
	}
}

func TestAPathLongerThanMacOSAllows(t *testing.T) {
	if _, err := Listen("/tmp/"+strings.Repeat("x", 120)+"/agent.sock", 0, nil, nil, nil); err == nil || !strings.Contains(err.Error(), "longer than macOS allows") {
		t.Errorf("err %v", err)
	}
}

func TestAWatchStreamsUntilTheClientStops(t *testing.T) {
	path := filepath.Join(sockDir(t), "agent.sock")
	closed := make(chan struct{})
	srv, _ := Listen(path, os.Getuid(), func(_ Req, c *Conn) func() {
		c.Write(js.Obj{{K: "n", V: 1}})
		c.Write(js.Obj{{K: "n", V: 2}})
		return func() { close(closed) }
	}, (&logged{}).log, nil)
	defer srv.Stop()
	var got []string
	Request(path, js.Obj{{K: "op", V: "watch"}}, func(r cli.Reply) bool {
		got = append(got, string(r.Raw))
		return len(got) < 2
	})
	if strings.Join(got, ",") != `{"n":1},{"n":2}` {
		t.Errorf("got %v", got)
	}
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("the stream's close wasn't called once the client went")
	}
}

func TestAnUploadIsTakenAfterItsLine(t *testing.T) {
	path := filepath.Join(sockDir(t), "agent.sock")
	srv, _ := Listen(path, os.Getuid(), func(_ Req, c *Conn) func() {
		h := sha256.New()
		n, _ := io.Copy(h, io.LimitReader(c.Take(), 300_000))
		c.Write(js.Obj{{K: "n", V: n}, {K: "sha", V: hex.EncodeToString(h.Sum(nil))}})
		c.End()
		return nil
	}, (&logged{}).log, nil)
	defer srv.Stop()
	file := filepath.Join(sockDir(t), "code")
	body := strings.Repeat("abc", 100_000)
	os.WriteFile(file, []byte(body), 0o600)
	sum := sha256.Sum256([]byte(body))
	r := Send(path, js.Obj{{K: "op", V: "upload"}}, file)
	if string(r.Raw) != `{"n":300000,"sha":"`+hex.EncodeToString(sum[:])+`"}` {
		t.Errorf("got %s", r.Raw)
	}
}

func rawAsk(t *testing.T, path, line string) string {
	c, err := net.Dial("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	io.WriteString(c, line)
	l, err := bufio.NewReader(c).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		t.Fatal(err)
	}
	return strings.TrimSpace(l)
}

func TestWhatIsntAnObjectIsRefusedWhereItIsRead(t *testing.T) {
	path := filepath.Join(sockDir(t), "agent.sock")
	srv, _ := Listen(path, os.Getuid(), func(Req, *Conn) func() { t.Error("handled junk"); return nil }, (&logged{}).log, nil)
	defer srv.Stop()
	for _, junk := range []string{"{\n", "3\n", "null\n", "[1]\n"} {
		if got := rawAsk(t, path, junk); !strings.Contains(got, `"ok":false`) || !strings.Contains(got, "JSON") {
			t.Errorf("%q: %s", junk, got)
		}
	}
}

func TestTheGateTakesOnlyTheApp(t *testing.T) {
	path := filepath.Join(sockDir(t), "agent.sock")
	l := &logged{}
	var sawPid int
	gate := &Gate{
		Needs: func(r Req) bool { return r.Str("op") == "app-only" },
		Check: func(token []byte) error {
			if len(token) != 32 {
				return errors.New("no token")
			}
			return errors.New("not the app")
		},
	}
	srv, _ := Listen(path, os.Getuid(), func(r Req, c *Conn) func() {
		sawPid = c.Peer().Pid
		c.Write(js.Obj{{K: "ok", V: true}, {K: "app", V: c.Peer().App()}})
		c.End()
		return nil
	}, l.log, gate)
	defer srv.Stop()
	if got := rawAsk(t, path, `{"op":"app-only"}`+"\n"); !strings.Contains(got, "not the app") {
		t.Errorf("app-only from a test: %s", got)
	}
	if got := rawAsk(t, path, `{"op":"view"}`+"\n"); got != `{"ok":true,"app":false}` {
		t.Errorf("view: %s", got)
	}
	if sawPid != os.Getpid() {
		t.Errorf("pid %d, want this test's %d", sawPid, os.Getpid())
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.lines) != 1 || !strings.HasPrefix(l.lines[0], "warn: ") {
		t.Errorf("log %v", l.lines)
	}
}

func TestAHandlerThatBreaksAnswersWithTheBug(t *testing.T) {
	path := filepath.Join(sockDir(t), "agent.sock")
	srv, _ := Listen(path, os.Getuid(), func(Req, *Conn) func() { panic("boom") }, (&logged{}).log, nil)
	defer srv.Stop()
	if got := rawAsk(t, path, `{"op":"x"}`+"\n"); !strings.Contains(got, "boom") {
		t.Errorf("got %s", got)
	}
}

func TestClosedSeesTheCallerGo(t *testing.T) {
	path := filepath.Join(sockDir(t), "agent.sock")
	done := make(chan bool)
	srv, _ := Listen(path, os.Getuid(), func(_ Req, c *Conn) func() {
		for range 200 {
			if c.Closed() {
				done <- true
				return nil
			}
			time.Sleep(10 * time.Millisecond)
		}
		done <- false
		return nil
	}, (&logged{}).log, nil)
	defer srv.Stop()
	c, _ := net.Dial("unix", path)
	io.WriteString(c, `{"op":"wait"}`+"\n")
	time.Sleep(50 * time.Millisecond)
	c.Close()
	if !<-done {
		t.Error("a waiting handler didn't see its caller go")
	}
}
