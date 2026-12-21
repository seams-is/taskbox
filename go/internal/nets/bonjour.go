package nets

// Bonjour on the direct path, an enhancement only: while Add a Mac is open (or taskbox pair waits), this Mac
// advertises _taskbox._tcp on its LAN interfaces and lists the Macs that advertise it, so the person picks one
// rather than typing its address. It runs in Taskbox.app's own binary (Taskbox --bonjour, app/Sources/Bonjour.swift:
// Apple's dns_sd to advertise and resolve, Network.framework's NWBrowser to browse), a child of this process that
// writes one JSON line per event and quits when its input closes. Nothing else needs it: with no app, a helper that
// fails, or Local Network denied, Add a Mac lists nobody here and the person types an address, as before.
// What it finds is a hint, never trust: a row is dialled like a typed address, and pairing's codes decide.

import (
	"bytes"
	"encoding/json"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/peer"
	"github.com/seams-is/taskbox/go/internal/run"
)

const (
	BonjourArg = "--bonjour"
	// BonjourService is RFC 6763 §7: _service._proto, the service name at most 15 characters. In app/Info.plist's
	// NSBonjourServices too.
	BonjourService = "_taskbox._tcp"
	// BonjourRetryMs: a helper that ends by itself (it failed, or quit) isn't started again for this long, however
	// often it is wanted.
	BonjourRetryMs = 60_000
	// BonjourSettleMs: taskbox pair reads the list again this long after the read that started Bonjour, which finds
	// a Mac within ms.
	BonjourSettleMs = 3_000
	// BonjourHeld is the most adverts it holds at once (the helper resolves as many): when full, the oldest goes
	// for the newest, as a Mac's own advert starts only when Add a Mac opens there, after any that were already
	// up. At most BonjourMax are listed, and only those whose hello answered with their name (macs.ts).
	BonjourHeld = 128
	BonjourMax  = 32
	// BonjourOS: a machine found by Bonjour advertises taskbox itself, whatever OS it is on (macs.ts lists it as
	// a Mac).
	BonjourOS = "taskbox"
)

// BonjourEvent is one line from the helper, as it means it: a Mac advertising (Found, its IPv4 addresses, resolved,
// and Port), one gone (Lost), Local Network denied (kDNSServiceErr_PolicyDenied), or a failure to log (Failed).
type BonjourEvent struct {
	Kind      string // "found", "lost", "denied" or "failed"
	Name      string // found and lost
	Addresses []string
	Port      int
	Failed    string
}

var instanceName = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?: \([2-9]\d{0,2}\))?$`)

// IsInstanceName is an instance name taskbox advertises: a Mac's LocalHostName, one DNS label of letters, digits
// and hyphens. Any other name is dropped, never rewritten, so a look-alike (another script, an invisible
// character) can't take or remove a real Mac's entry. Names are matched as they are written. One that macOS renamed
// on a conflict ("mac-b (2)", DNSServiceRegister without NoAutoRename) is taken too: its hello's name decides which
// is the real Mac (macs.ts).
func IsInstanceName(s string) bool { return instanceName.MatchString(s) }

var renamed = regexp.MustCompile(` \(\d+\)$`)

// AdvertBase is the name an advert is for: without macOS's " (2)".
func AdvertBase(name string) string { return renamed.ReplaceAllString(name, "") }

// A failure's words from the helper are data: control and format characters out, cut short.
var helperUnsafe = regexp.MustCompile("[\\p{Cc}\\p{Cf}\\x{2028}\\x{2029}]+")

func clean(v string) string {
	return js.Slice(js.Trim(spaces.ReplaceAllString(helperUnsafe.ReplaceAllString(v, " "), " ")), 300)
}

func stringOf(raw json.RawMessage) (string, bool) {
	var s string
	return s, json.Unmarshal(raw, &s) == nil
}

// EventOf reads one line the helper wrote; ok is false for a line that isn't one of its events.
func EventOf(line string) (e BonjourEvent, ok bool) {
	o := object(json.RawMessage(strings.TrimSpace(line)))
	if o == nil {
		return e, false
	}
	if string(o["denied"]) == "true" {
		return BonjourEvent{Kind: "denied"}, true
	}
	if s, ok := stringOf(o["failed"]); ok {
		return BonjourEvent{Kind: "failed", Failed: clean(s)}, true
	}
	if s, ok := stringOf(o["lost"]); ok && IsInstanceName(s) {
		return BonjourEvent{Kind: "lost", Name: s}, true
	}
	var list []json.RawMessage
	if s, ok := stringOf(o["found"]); ok && IsInstanceName(s) && json.Unmarshal(o["addresses"], &list) == nil {
		port := peer.PeerPort
		var p float64
		if json.Unmarshal(o["port"], &p) == nil && js.IsInteger(p) && p > 0 && p < 65536 {
			port = int(p)
		}
		addrs := []string{}
		for _, a := range list {
			if v, ok := stringOf(a); ok && IsDirectAddress(v) {
				addrs = append(addrs, v)
			}
		}
		return BonjourEvent{Kind: "found", Name: s, Addresses: addrs[:min(len(addrs), 8)], Port: port}, true
	}
	return e, false
}

// Helper is a running helper, as the engine holds it: Kill ends it; Wait blocks until it has ended, and gives its
// exit code, nil for none (killed by a signal).
type Helper interface {
	Kill()
	Wait() *int
}

// SpawnHelper starts the helper with argv; its lines come to onLine. nil when it can't start.
type SpawnHelper func(argv []string, onLine func(line string)) Helper

// Advert is what the helper is started with: this Mac's name (the instance it advertises), the port the direct
// listener is on, and the LAN interfaces to advertise on (never a VM bridge: a job's VM doesn't hear it).
type Advert struct {
	Name       string
	Port       int
	Interfaces []string
}

// BonjourDeps: App is Taskbox.app, "" when this engine isn't inside one (tests, a checkout): no helper.
type BonjourDeps struct {
	App   string
	Spawn SpawnHelper
	Now   func() int64
	Log   func(line string)
}

type advert struct {
	name      string
	addresses []string
	port      int
}

// Bonjour is the client of the helper.
type Bonjour struct {
	d  BonjourDeps
	mu sync.Mutex

	helper     Helper
	running    string // the argv it runs with, joined
	ended      int64  // when a helper last ended by itself
	hasEnded   bool
	found      []advert // in the order they came: the oldest first
	failedSaid bool     // a failure is logged once a run
	denied     bool
}

func NewBonjour(d BonjourDeps) *Bonjour { return &Bonjour{d: d} }

// Denied is the helper's own word that macOS refused it Local Network access: a hint for Add a Mac's line only, as
// the helper's decision may not be this process's.
func (b *Bonjour) Denied() bool { b.mu.Lock(); defer b.mu.Unlock(); return b.denied }

// On is whether a helper is running.
func (b *Bonjour) On() bool { b.mu.Lock(); defer b.mu.Unlock(); return b.helper != nil }

// Want is each turn's, and when Add a Mac opens or closes: what to advertise now, or nil to stop. A change starts
// it afresh.
func (b *Bonjour) Want(w *Advert) {
	var argv []string
	if w != nil && b.d.App != "" && len(w.Interfaces) > 0 {
		argv = append([]string{b.d.App + "/Contents/MacOS/Taskbox", BonjourArg, w.Name, strconv.Itoa(w.Port)}, w.Interfaces...)
	}
	key := strings.Join(argv, "\x00")
	b.mu.Lock()
	if key == b.running {
		b.mu.Unlock()
		return
	}
	b.stopLocked()
	if argv == nil || (b.hasEnded && b.d.Now()-b.ended < BonjourRetryMs) {
		b.mu.Unlock()
		return
	}
	// The helper's lines may come before Spawn returns: they wait on the lock until it is held.
	h := b.d.Spawn(argv, b.line)
	if h == nil {
		b.ended, b.hasEnded = b.d.Now(), true
		b.mu.Unlock()
		return
	}
	b.helper, b.running, b.failedSaid = h, key, false
	b.mu.Unlock()
	go func() {
		code := h.Wait()
		b.mu.Lock()
		if b.helper != h {
			b.mu.Unlock()
			return // stopped on purpose
		}
		b.helper, b.running, b.found = nil, "", nil
		b.ended, b.hasEnded = b.d.Now(), true
		b.mu.Unlock()
		if code == nil || *code != 0 {
			c := "null"
			if code != nil {
				c = strconv.Itoa(*code)
			}
			b.d.Log(copy.Say("bonjour.ended", "code", c))
		}
	}()
}

func (b *Bonjour) stopLocked() {
	h := b.helper
	b.helper, b.running, b.found = nil, "", nil
	if h != nil {
		h.Kill()
	}
}

func (b *Bonjour) Stop() { b.mu.Lock(); defer b.mu.Unlock(); b.stopLocked() }

func (b *Bonjour) indexOf(name string) int {
	for i, f := range b.found {
		if f.name == name {
			return i
		}
	}
	return -1
}

func (b *Bonjour) forget(name string) {
	if i := b.indexOf(name); i >= 0 {
		b.found = append(b.found[:i:i], b.found[i+1:]...)
	}
}

// line is one line from the helper.
func (b *Bonjour) line(l string) {
	e, ok := EventOf(l)
	if !ok {
		return
	}
	var say string
	b.mu.Lock()
	switch {
	case e.Kind == "denied":
		if !b.denied {
			say = copy.Say("bonjour.denied")
		}
		b.denied = true
	case e.Kind == "failed":
		if !b.failedSaid {
			say = copy.Say("bonjour.failed", "why", e.Failed)
		}
		b.failedSaid = true
	case e.Kind == "lost":
		b.forget(e.Name)
	case len(e.Addresses) == 0:
		b.forget(e.Name)
	default:
		if i := b.indexOf(e.Name); i >= 0 {
			b.found[i] = advert{e.Name, e.Addresses, e.Port}
		} else {
			if len(b.found) >= BonjourHeld {
				b.found = b.found[1:]
			}
			b.found = append(b.found, advert{e.Name, e.Addresses, e.Port})
		}
		b.denied = false
	}
	b.mu.Unlock()
	if say != "" {
		b.d.Log(say)
	}
}

// Machines are the Macs advertising now, as the direct network lists them: never this Mac (by its name or an
// address of its own), and only at an address keep(ip) takes: one on a network this Mac is directly on, never a VM
// bridge. Newest first: the order their hellos go in (macs.ts listMacs).
func (b *Bonjour) Machines(self string, keep func(ip string) bool) []Node {
	b.mu.Lock()
	defer b.mu.Unlock()
	var out []Node
	for i := len(b.found) - 1; i >= 0; i-- {
		f := b.found[i]
		if strings.EqualFold(AdvertBase(f.name), self) {
			continue
		}
		ip := ""
		for _, a := range f.addresses {
			if keep(a) {
				ip = a
				break
			}
		}
		if ip == "" {
			continue
		}
		address := ip
		if f.port != peer.PeerPort {
			address = ip + ":" + strconv.Itoa(f.port)
		}
		out = append(out, Node{ID: "bonjour:" + f.name, Online: true, Address: address, Name: f.name, OS: BonjourOS})
	}
	return out
}

// Openers are who has Add a Mac open (the app, each taskbox pair), each until its window lapses: Bonjour runs while
// any is, so one closing (taskbox pair ending) stops nobody else's.
type Openers struct {
	mu    sync.Mutex
	until map[string]int64
}

func (o *Openers) Open(opener string, until int64) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.until == nil {
		o.until = map[string]int64{}
	}
	o.until[opener] = until
}

func (o *Openers) Close(opener string) { o.mu.Lock(); defer o.mu.Unlock(); delete(o.until, opener) }

func (o *Openers) Any(now int64) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	for k, t := range o.until {
		if now >= t {
			delete(o.until, k)
		}
	}
	return len(o.until) > 0
}

type process struct {
	cmd  *exec.Cmd
	done chan *int
}

func (p *process) Kill() { _ = p.cmd.Process.Kill() }

func (p *process) Wait() *int { return <-p.done }

// SpawnProcess is the real helper: Taskbox.app's binary, with no environment from this process (run.Env), its input
// a pipe that closes when this process ends (so it never outlives it), its lines read as they come. Output that
// goes past 64,000 bytes with no line end isn't the helper's: what has come is dropped.
func SpawnProcess(argv []string, onLine func(line string)) Helper {
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Env = append([]string{}, run.Env...)
	if _, err := cmd.StdinPipe(); err != nil {
		return nil
	}
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return nil
	}
	p := &process{cmd: cmd, done: make(chan *int, 1)}
	go func() {
		var part []byte
		buf := make([]byte, 4096)
		for {
			n, err := out.Read(buf)
			part = append(part, buf[:n]...)
			if len(part) > 64_000 {
				part = part[:0]
			}
			for {
				i := bytes.IndexByte(part, '\n')
				if i < 0 {
					break
				}
				onLine(string(part[:i]))
				part = part[i+1:]
			}
			if err != nil {
				break
			}
		}
		// Wait closes the pipes. A helper killed by a signal has no code.
		var code *int
		if err := cmd.Wait(); err == nil {
			zero := 0
			code = &zero
		} else if x, ok := err.(*exec.ExitError); ok && x.ExitCode() >= 0 {
			c := x.ExitCode()
			code = &c
		}
		p.done <- code
	}()
	return p
}
