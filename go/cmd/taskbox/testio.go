//go:build darwin && testhooks

// The tests' Io: in a build with the testhooks tag only, never a shipped one (CI checks the shipped binary has none
// of this). With TASKBOX_TEST_IO naming a socket, every part of the CLI's world goes to the test that ran it
// (test/go-cli.ts): the background process, the terminal, the clock and the files, so the TypeScript CLI's own
// tests drive this binary through the Io each already builds, fakes and all.
package main

import (
	"bufio"
	"encoding/json"
	"net"
	"os"
	"strconv"
	"strings"

	"github.com/seams-is/taskbox/go/internal/cli"
	"github.com/seams-is/taskbox/go/internal/js"
)

func init() { testIO = remoteIO }

func remoteIO() (cli.Io, bool) {
	path := os.Getenv("TASKBOX_TEST_IO")
	if path == "" {
		return cli.Io{}, false
	}
	has := map[string]bool{}
	for _, k := range strings.Split(os.Getenv("TASKBOX_TEST_HAS"), ",") {
		has[k] = true
	}
	pid, _ := strconv.Atoi(os.Getenv("TASKBOX_TEST_PID"))
	// One connection a call: a line asked, lines answered, closed.
	rpc := func(req js.Obj, onLine func([]byte) bool) {
		c, err := net.Dial("unix", path)
		if err != nil {
			os.Exit(3) // the test went: nothing to say it to
		}
		defer c.Close()
		c.Write(append(js.Marshal(req), '\n'))
		r := bufio.NewReaderSize(c, 1<<20)
		for {
			l, err := r.ReadBytes('\n')
			if err != nil {
				return
			}
			if !onLine(l[:len(l)-1]) {
				return
			}
		}
	}
	one := func(fn string, kv ...js.KV) map[string]json.RawMessage {
		var got map[string]json.RawMessage
		rpc(append(js.Obj{{K: "fn", V: fn}}, kv...), func(l []byte) bool { json.Unmarshal(l, &got); return false })
		if got == nil {
			os.Exit(3)
		}
		return got
	}
	str := func(raw json.RawMessage) string { var s string; json.Unmarshal(raw, &s); return s }
	reply := func(l []byte) cli.Reply {
		r, err := cli.ReplyOf(l)
		if err != nil {
			os.Exit(3)
		}
		return r
	}
	io := cli.Io{
		Call: func(req js.Obj) cli.Reply {
			var got cli.Reply
			rpc(js.Obj{{K: "fn", V: "call"}, {K: "req", V: req}}, func(l []byte) bool { got = reply(l); return false })
			if got.M == nil {
				os.Exit(3)
			}
			return got
		},
		Stream: func(req js.Obj, onLine func(cli.Reply) bool) {
			rpc(js.Obj{{K: "fn", V: "stream"}, {K: "req", V: req}}, func(l []byte) bool { return onLine(reply(l)) })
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
			var got cli.Reply
			rpc(js.Obj{{K: "fn", V: "upload"}, {K: "req", V: req}, {K: "file", V: file}}, func(l []byte) bool { got = reply(l); return false })
			if got.M == nil {
				os.Exit(3)
			}
			return got
		}
	}
	if has["unpack"] {
		io.Unpack = func(archive, dir string, force bool) string {
			return str(one("unpack", js.KV{K: "archive", V: archive}, js.KV{K: "dir", V: dir}, js.KV{K: "force", V: force})["why"])
		}
	}
	return io, true
}
