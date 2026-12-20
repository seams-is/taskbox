//go:build darwin && testhooks

// The tests' Io: in a build with the testhooks tag only, never a shipped one (CI checks the shipped binary has none
// of this). With TASKBOX_TEST_IO naming a folder of two pipes, every part of the CLI's world goes to the test that ran it
// (test/go-cli.ts): the background process, the terminal, the clock and the files, so the TypeScript CLI's own
// tests drive this binary through the Io each already builds, fakes and all.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/seams-is/taskbox/go/internal/cli"
	"github.com/seams-is/taskbox/go/internal/js"
)

func init() { testIO = remoteIO }

func remoteIO() (cli.Io, bool) {
	dir := os.Getenv("TASKBOX_TEST_IO")
	if dir == "" {
		return cli.Io{}, false
	}
	has := map[string]bool{}
	for _, k := range strings.Split(os.Getenv("TASKBOX_TEST_HAS"), ",") {
		has[k] = true
	}
	pid, _ := strconv.Atoi(os.Getenv("TASKBOX_TEST_PID"))
	// Two pipes, opened in the order the test opens them: requests out, answers in. The test reads them with the
	// JavaScript thread held, so its world stands still while this CLI works, as it does while main() runs code
	// between two awaits; it lets it run only while it waits on what an await would.
	w, err := os.OpenFile(filepath.Join(dir, "req"), os.O_WRONLY, 0)
	if err != nil {
		lost()
	}
	f, err := os.Open(filepath.Join(dir, "ans"))
	if err != nil {
		lost()
	}
	r := bufio.NewReaderSize(f, 1<<20)
	send := func(req js.Obj) { w.Write(append(js.Marshal(req), '\n')) }
	recv := func() []byte {
		l, err := r.ReadBytes('\n')
		if err != nil {
			lost()
		}
		return l[:len(l)-1]
	}
	one := func(fn string, kv ...js.KV) map[string]json.RawMessage {
		send(append(js.Obj{{K: "fn", V: fn}}, kv...))
		var got map[string]json.RawMessage
		if json.Unmarshal(recv(), &got) != nil || got == nil {
			lost()
		}
		return got
	}
	str := func(raw json.RawMessage) string { var s string; json.Unmarshal(raw, &s); return s }
	reply := func(l []byte) cli.Reply {
		r, err := cli.ReplyOf(l)
		if err != nil {
			lost()
		}
		return r
	}
	ask := func(req js.Obj) cli.Reply { send(req); return reply(recv()) }
	io := cli.Io{
		Call: func(req js.Obj) cli.Reply { return ask(js.Obj{{K: "fn", V: "call"}, {K: "req", V: req}}) },
		// Each line answered with whether to go on: the test's own stream stops when this CLI says so.
		Stream: func(req js.Obj, onLine func(cli.Reply) bool) {
			send(js.Obj{{K: "fn", V: "stream"}, {K: "req", V: req}})
			for {
				var m map[string]json.RawMessage
				if json.Unmarshal(recv(), &m) != nil {
					lost()
				}
				line, ok := m["line"]
				if !ok {
					return // the stream ended
				}
				more := onLine(reply(line))
				send(js.Obj{{K: "fn", V: "next"}, {K: "more", V: more}})
				if !more {
					return
				}
			}
		},
		Out:    func(l string) { one("out", js.KV{K: "line", V: l}) },
		TTY:    os.Getenv("TASKBOX_TEST_TTY") == "1",
		Prompt: func(q string) string { return str(one("prompt", js.KV{K: "q", V: q})["s"]) },
		Sleep:  func(ms int64) { one("sleep", js.KV{K: "ms", V: ms}) },
		Now: func() int64 {
			var n float64
			json.Unmarshal(one("now")["n"], &n)
			return int64(n)
		},
		Version: os.Getenv("TASKBOX_TEST_VERSION"),
		Pid:     pid,
	}
	if has["err"] {
		io.Err = func(l string) { one("err", js.KV{K: "line", V: l}) }
	}
	if has["folder"] {
		io.Folder = func(p string) (string, bool) {
			g := one("folder", js.KV{K: "path", V: p})
			return str(g["s"]), string(g["ok"]) == "true"
		}
	}
	if has["env"] {
		io.Env = func(n string) (string, bool) {
			g := one("env", js.KV{K: "name", V: n})
			return str(g["s"]), string(g["ok"]) == "true"
		}
	}
	if has["screen"] {
		io.Screen = func() bool { return string(one("screen")["b"]) == "true" }
	}
	if has["start"] {
		io.Start = func() string { return str(one("start")["why"]) }
	}
	if has["pack"] {
		io.Pack = func(dir *string) (*cli.Packed, string) {
			var kv []js.KV
			if dir != nil {
				kv = []js.KV{{K: "dir", V: *dir}}
			}
			g := one("pack", kv...)
			if why := str(g["why"]); why != "" {
				return nil, why
			}
			if _, ok := g["file"]; !ok {
				return nil, ""
			}
			var size int64
			json.Unmarshal(g["size"], &size)
			handle := str(g["handle"])
			return &cli.Packed{File: str(g["file"]), Size: size, Sha256: str(g["sha256"]), Commit: str(g["commit"]), What: str(g["what"]),
				Drop: func() { one("drop", js.KV{K: "handle", V: handle}) }}, ""
		}
	}
	if has["upload"] {
		io.Upload = func(req js.Obj, file string) cli.Reply {
			return ask(js.Obj{{K: "fn", V: "upload"}, {K: "req", V: req}, {K: "file", V: file}})
		}
	}
	if has["unpack"] {
		io.Unpack = func(archive, dir string, force bool) string {
			return str(one("unpack", js.KV{K: "archive", V: archive}, js.KV{K: "dir", V: dir}, js.KV{K: "force", V: force})["why"])
		}
	}
	return io, true
}

// lost: the test's end closed, so there is no one to say anything to; said on stderr, which the test reads as a crash.
func lost() {
	fmt.Fprintln(os.Stderr, "go-cli: the test's end of the Io closed")
	os.Exit(3)
}
