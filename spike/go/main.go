// Spike (not for merge): the Go side of the Go-vs-Bun slice, standard library only. One binary, as taskbox is:
// `taskbox agent run` is the background process (the local socket, the 5 s turn, the engine, a fake executor);
// `taskbox status --json` is the thin client, the same three round trips the real CLI makes (recheck, view, view).
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

const (
	version    = "4.0.0-rc.7"
	turn       = 5 * time.Second
	lineMax    = 512 * 1024
	sunPathMax = 103
	name       = "the-box"
)

func socketPath() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, "Library", "Application Support", "taskbox", "agent.sock")
}

func main() {
	args := os.Args[1:]
	switch {
	case len(args) >= 2 && args[0] == "agent" && args[1] == "run":
		agent()
	case len(args) >= 1 && args[0] == "status":
		os.Exit(status(len(args) > 1 && args[1] == "--json"))
	case len(args) >= 1 && args[0] == "help":
		fmt.Println("taskbox: run work on your Macs.\n\n  taskbox status [MAC]   what this Mac and its paired Macs are doing\n  taskbox help           this")
	default:
		fmt.Fprintln(os.Stderr, "taskbox: unknown command. Try taskbox help.")
		os.Exit(2)
	}
}

// --- the client ---------------------------------------------------------------------------------------------

func ask(req any) (map[string]any, error) {
	c, err := net.Dial("unix", socketPath())
	if err != nil {
		return nil, err
	}
	defer c.Close()
	b, _ := json.Marshal(req)
	if _, err := c.Write(append(b, '\n')); err != nil {
		return nil, err
	}
	r := bufio.NewReaderSize(c, 64*1024)
	line, err := r.ReadBytes('\n')
	if err != nil {
		return nil, errors.New("the answer was cut off")
	}
	var v map[string]any
	return v, json.Unmarshal(line, &v)
}

func status(asJSON bool) int {
	ask(map[string]any{"op": "recheck"})
	first, err := ask(map[string]any{"op": "view"})
	if err != nil {
		if errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED) {
			fmt.Println("taskbox isn't running. Open Taskbox, or run taskbox start.")
			return 0
		}
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	_ = first
	v, err := ask(map[string]any{"op": "view"})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if asJSON {
		b, _ := json.Marshal(v)
		os.Stdout.Write(append(b, '\n'))
		return 0
	}
	items, _ := v["items"].([]any)
	fmt.Printf("%s  %s, %d items\n", v["name"], v["install"], len(items))
	return 0
}

// --- the background process ---------------------------------------------------------------------------------

type agentState struct {
	mu    sync.Mutex
	m     *Model
	later []Event
}

func (a *agentState) send(e Event) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.sendLocked(e)
}

// The fake executor, as spike/bun has it: a VM is up at once, the job ends a turn later, cleanup at once.
func (a *agentState) sendLocked(e Event) string {
	r := Step(a.m, e, time.Now().UnixMilli())
	if r.Refused != "" {
		return r.Refused
	}
	a.m = r.Model
	var next []Event
	for _, f := range r.Effects {
		switch f.Do {
		case "start-item":
			next = append(next, Event{Type: "item-up", ID: f.ID})
			a.later = append(a.later, Event{Type: "item-finished", ID: f.ID, Result: "exit 0"})
		case "clean-up":
			next = append(next, Event{Type: "cleaned-up", ID: f.ID})
		}
	}
	for _, n := range next {
		a.sendLocked(n)
	}
	return ""
}

type itemRow struct {
	ID     string `json:"id"`
	State  string `json:"state"`
	Kind   string `json:"kind"`
	Shape  string `json:"shape"`
	From   string `json:"from"`
	Since  int64  `json:"since"`
	Reason string `json:"reason,omitempty"`
}

type viewAnswer struct {
	OK         bool           `json:"ok"`
	Agent      string         `json:"agent"`
	Name       string         `json:"name"`
	Install    string         `json:"install"`
	Version    string         `json:"version"`
	Generation int            `json:"generation"`
	View       map[string]any `json:"view"`
	Items      []itemRow      `json:"items"`
	Older      int            `json:"older,omitempty"`
}

var emptyView = map[string]any{"self": map[string]any{"word": "Ready"}, "offered": []any{}, "peers": []any{}, "needsYou": []any{}, "alarms": []any{}}

func (a *agentState) viewOf() viewAnswer {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now().UnixMilli()
	shown, older := shownItems(a.m, now)
	items := make([]itemRow, 0, len(shown))
	for _, i := range shown {
		items = append(items, itemRow{ID: i.ID, State: i.State, Kind: i.Kind, Shape: i.Shape, From: i.From, Since: i.Since, Reason: waitingFor(a.m, i)})
	}
	return viewAnswer{OK: true, Agent: version, Name: a.m.Self.Name, Install: a.m.Install.State, Version: a.m.Install.Version, Generation: a.m.Admission.Generation, View: emptyView, Items: items, Older: older}
}

func agent() {
	uid := os.Getuid()
	m := &Model{Items: map[string]*Item{}, Caps: map[string]int{"macos": 2, "linux": 8, "host": 8}, RAMGB: 64}
	m.Self.Name, m.Self.UID = name, uid
	m.Install.State, m.Install.Version = "installed", "4.0.0"
	m.Admission.State = "open"
	m.Offers.VM, m.Offers.Host, m.Offers.Github = true, true, true
	a := &agentState{m: m}
	seed, _ := strconv.Atoi(os.Getenv("SPIKE_ITEMS"))
	if os.Getenv("SPIKE_ITEMS") == "" {
		seed = 1000
	}
	by := func() *By { return &By{Mac: name, At: time.Now().UnixMilli(), Person: true} }
	for i := range seed {
		if why := a.send(Event{Type: "submit", By: by(), Item: &Item{ID: fmt.Sprintf("old-%d", i), Kind: "linux", Shape: "job", MemoryGB: 1}}); why != "" {
			log.Fatalf("seed: %s", why)
		}
		a.flush()
	}

	path := socketPath()
	if len(path) > sunPathMax {
		log.Fatalf("the socket's path is %d characters; the most is %d", len(path), sunPathMax)
	}
	must(os.MkdirAll(filepath.Dir(path), 0o700))
	must(os.Chmod(filepath.Dir(path), 0o700))
	os.Remove(path)
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	must(err)
	go func() {
		for range time.Tick(turn) {
			a.flush()
			a.send(Event{Type: "tick"})
		}
	}()
	fmt.Printf("ready %d\n", len(a.m.Items))
	for {
		c, err := ln.AcceptUnix()
		if err != nil {
			log.Printf("accept: %v", err)
			continue
		}
		go a.serve(c, uid)
	}
}

func (a *agentState) flush() {
	a.mu.Lock()
	defer a.mu.Unlock()
	later := a.later
	a.later = nil
	for _, e := range later {
		a.sendLocked(e)
	}
}

func (a *agentState) serve(c *net.UnixConn, uid int) {
	defer c.Close()
	if who, ok := peerUID(c); !ok || who != uid {
		log.Printf("refused a connection from uid %d", who)
		return
	}
	c.SetDeadline(time.Now().Add(30 * time.Second))
	r := bufio.NewReaderSize(c, 64*1024)
	var line []byte
	for {
		chunk, isPrefix, err := r.ReadLine()
		if err != nil {
			return
		}
		line = append(line, chunk...)
		if len(line) > lineMax {
			return
		}
		if !isPrefix {
			break
		}
	}
	var req map[string]any
	write := func(v any) {
		b, _ := json.Marshal(v)
		c.Write(append(b, '\n'))
	}
	if err := json.Unmarshal(bytes.TrimSpace(line), &req); err != nil {
		write(map[string]any{"ok": false, "why": "That wasn't JSON."})
		return
	}
	switch req["op"] {
	case "view":
		write(a.viewOf())
	case "recheck":
		write(map[string]any{"ok": true, "agent": version})
	case "submit":
		id, _ := req["id"].(string)
		if why := a.send(Event{Type: "submit", By: &By{Mac: name, At: time.Now().UnixMilli(), Person: true}, Item: &Item{ID: id, Kind: "linux", Shape: "job", MemoryGB: 1}}); why != "" {
			write(map[string]any{"ok": false, "why": why})
		} else {
			write(map[string]any{"ok": true, "agent": version})
		}
	default:
		write(map[string]any{"ok": false, "why": "unknown op"})
	}
}

// The uid at the other end, from the kernel (getsockopt SOL_LOCAL LOCAL_PEERCRED, sys/un.h: struct xucred), with
// the standard library's raw syscall: no cgo, no golang.org/x/sys. Socket.ts reads the same with getpeereid.
func peerUID(c *net.UnixConn) (int, bool) {
	raw, err := c.SyscallConn()
	if err != nil {
		return -1, false
	}
	const solLocal, localPeerCred = 0, 1
	var cred struct {
		Version uint32
		UID     uint32
		NGroups int16
		_       int16
		Groups  [16]uint32
	}
	size := uint32(unsafe.Sizeof(cred))
	var errno syscall.Errno
	raw.Control(func(fd uintptr) {
		_, _, errno = syscall.Syscall6(syscall.SYS_GETSOCKOPT, fd, solLocal, localPeerCred, uintptr(unsafe.Pointer(&cred)), uintptr(unsafe.Pointer(&size)), 0)
	})
	if errno != 0 || cred.Version != 0 {
		return -1, false
	}
	return int(cred.UID), true
}

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}
