// Package cli is taskbox's command line on the new engine, ported from src/shell/main.ts: a thin client. Each
// command sends requests to this Mac's background process over the local socket and prints what the engine shows.
// It keeps no state and never uses sudo. Everything it touches outside itself comes through Io, as in TypeScript,
// so the same tests drive both.
package cli

import (
	"encoding/json"
	"errors"

	"github.com/seams-is/taskbox/go/internal/js"
)

// Io is the CLI's world: the background process, the terminal, the clock and the files. A nil func is one this
// caller doesn't have (as an optional member of TypeScript's Io).
type Io struct {
	Call   func(req js.Obj) Reply
	Stream func(req js.Obj, onLine func(Reply) bool) // onLine false: stop reading
	Out    func(line string)
	Err    func(line string) // stderr: taskbox exec's command's own, and taskbox's words around it (nil: Out)
	TTY    bool              // a person at a terminal, who can answer prompts. It proves nothing: a person's yes is made in the app
	Prompt func(q string) string
	Sleep  func(ms int64)
	// A folder's full path, if it is one on this Mac; and a variable of the CLI's own environment.
	Folder func(path string) (string, bool)
	Env    func(name string) (string, bool)
	// false: no one at this Mac's screen sees what the CLI opens (over ssh, or another account is logged in there).
	Screen func() bool
	// taskbox start: opens Taskbox, which starts the background process, and waits for it to answer ("" is ok).
	Start   func() (why string)
	Version string // "" unknown
	// A job's code: the folder named, or the repo the CLI runs in at HEAD (nil, "": in no repo).
	Pack func(dir *string) (*Packed, string)
	// A request with a file's bytes after it, as a stream; the agent's answer.
	Upload func(req js.Obj, file string) Reply
	// Outputs (an archive of out/) into a folder here; or why not.
	Unpack func(archive, dir string, force bool) string
	Now    func() int64
	Pid    int // this process's, for the opener of Add a Mac's search
}

// Packed is a job's code, packed as one archive, and what is said of it.
type Packed struct {
	File   string
	Size   int64
	Sha256 string
	Commit string
	What   string
	Drop   func()
}

// Reply is one answer line from the background process: its keys, each as JSON, and the line as it came.
type Reply struct {
	M   map[string]json.RawMessage
	Raw []byte
}

var errNotObject = errors.New("not a JSON object")

// ReplyOf reads one answer line. Anything but a JSON object is refused here, where it's read.
func ReplyOf(line []byte) (Reply, error) {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(line, &m); err != nil {
		return Reply{}, err
	}
	if m == nil {
		return Reply{}, errNotObject
	}
	return Reply{M: m, Raw: append([]byte(nil), line...)}, nil
}

// ReplyFrom is an answer made here (the background process stopped, say), as if it had come over the socket.
func ReplyFrom(o js.Obj) Reply {
	r, _ := ReplyOf(js.Marshal(o))
	return r
}

func (r Reply) has(k string) bool { _, ok := r.M[k]; return ok }

// Truthy is r[k] as JavaScript tests it.
func (r Reply) Truthy(k string) bool { return js.Truthy(r.M[k]) }

// Is is r[k] === true.
func (r Reply) Is(k string) bool { return string(r.M[k]) == "true" }

func (r Reply) ok() bool { return r.Truthy("ok") }

// Str is r[k] when it is a string.
func (r Reply) Str(k string) (string, bool) {
	raw, ok := r.M[k]
	if !ok || len(raw) == 0 || raw[0] != '"' {
		return "", false
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

// String is String(r[k]).
func (r Reply) String(k string) string { return js.String(r.M[k]) }

// Num is Number(r[k]) of a JSON number; NaN for anything else.
func (r Reply) Num(k string) (float64, bool) {
	var f float64
	raw, ok := r.M[k]
	if !ok || json.Unmarshal(raw, &f) != nil {
		return 0, false
	}
	return f, true
}

// Decode reads r[k] into v; false when it is missing, null or another shape.
func (r Reply) Decode(k string, v any) bool {
	raw, ok := r.M[k]
	if !ok || string(raw) == "null" {
		return false
	}
	return json.Unmarshal(raw, v) == nil
}

// whyOf is the reason an answer gives, or that it gave none.
func whyOf(r Reply) string {
	if s, ok := r.Str("why"); ok && s != "" {
		return s
	}
	return say("cli.no-reason")
}
