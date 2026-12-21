package nets

// The Tailscale network provider (tailnet.ts): this Mac's Tailscale, read through the Tailscale app's own CLI by its
// fixed path: whether it is up, this Mac's tailnet address, and its peers. Reads only; taskbox never changes
// Tailscale. Its WireGuard encrypts every hop between Macs.

import (
	"bytes"
	"encoding/json"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/run"
)

const TailscaleApp = "/Applications/Tailscale.app"

// TailnetRange is the tailnet's addresses: once tailscaled runs the box routes them, and a VM must reach none.
const TailnetRange = "100.64.0.0/10"

var TailscaleVMBlock = []string{TailnetRange}

// TailnetDeps is what a read of Tailscale needs. App and Exists default to the real app and the real file system.
type TailnetDeps struct {
	Run    run.Runner
	App    string
	Exists func(path string) bool
}

func (d TailnetDeps) cli() string {
	app := d.App
	if app == "" {
		app = TailscaleApp
	}
	return app + "/Contents/MacOS/Tailscale"
}

func (d TailnetDeps) exists(path string) bool {
	if d.Exists != nil {
		return d.Exists(path)
	}
	_, err := os.Stat(path)
	return err == nil
}

// Text from Tailscale is data: control, format, bidirectional and separator characters out, spaces squeezed, cut
// short. The TypeScript also takes out lone surrogates, which JSON turns into U+FFFD here (and so does text that
// isn't UTF-8), so U+FFFD goes too.
var (
	unsafeChars = regexp.MustCompile("[\\p{Cc}\\p{Cf}\\x{2028}\\x{2029}\\x{FFF9}-\\x{FFFB}\\x{FFFD}]+")
	// JavaScript's \s, which Go's is not.
	spaces = regexp.MustCompile("[\\t\\n\\v\\f\\r \\x{a0}\\x{1680}\\x{2000}-\\x{200a}\\x{2028}\\x{2029}\\x{202f}\\x{205f}\\x{3000}\\x{feff}]+")
)

// scrub is the text of a JSON string, cleaned, and at most max UTF-16 units; "" for anything that isn't a string.
func scrub(raw json.RawMessage, max int) string {
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return ""
	}
	return scrubText(s, max)
}

func scrubText(s string, max int) string {
	return js.Slice(js.Trim(spaces.ReplaceAllString(unsafeChars.ReplaceAllString(s, " "), " ")), max)
}

var tsAddress = regexp.MustCompile(`^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$`)

// IsTailscaleAddress is 100.64.0.0/10, written plainly: no leading zeros, each part 0 to 255.
func IsTailscaleAddress(a string) bool {
	m := tsAddress.FindStringSubmatch(a)
	if m == nil {
		return false
	}
	var n [4]int
	for i, p := range m[1:] {
		n[i], _ = strconv.Atoi(p)
		if n[i] > 255 || (len(p) > 1 && p[0] == '0') {
			return false
		}
	}
	return n[0] == 100 && n[1] >= 64 && n[1] <= 127
}

var idRe = regexp.MustCompile(`^[A-Za-z0-9]{2,64}$`)

// object is a JSON object's keys, or nil when raw is anything else (an array, null, a number...).
func object(raw json.RawMessage) map[string]json.RawMessage {
	var m map[string]json.RawMessage
	if len(raw) == 0 || raw[0] != '{' || json.Unmarshal(raw, &m) != nil {
		return nil
	}
	return m
}

// ordered is an object's values in the order it wrote them, as Object.values has them for names that aren't whole
// numbers (Tailscale's are node keys). A key written twice keeps its first place and its last value.
func ordered(raw json.RawMessage) []json.RawMessage {
	d := json.NewDecoder(bytes.NewReader(raw))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return nil
	}
	var vals []json.RawMessage
	at := map[string]int{}
	for d.More() {
		k, err := d.Token()
		var v json.RawMessage
		if err != nil || d.Decode(&v) != nil {
			return nil
		}
		if i, seen := at[k.(string)]; seen {
			vals[i] = v
		} else {
			at[k.(string)] = len(vals)
			vals = append(vals, v)
		}
	}
	return vals
}

// firstAddress is the first of a JSON array's strings that is a Tailscale address.
func firstAddress(raw json.RawMessage) string {
	var list []json.RawMessage
	if json.Unmarshal(raw, &list) != nil {
		return ""
	}
	for _, e := range list {
		var s string
		if json.Unmarshal(e, &s) == nil && IsTailscaleAddress(s) {
			return s
		}
	}
	return ""
}

func idOf(raw json.RawMessage) (string, bool) {
	var s string
	if json.Unmarshal(raw, &s) != nil || !idRe.MatchString(s) {
		return "", false
	}
	return s, true
}

// peerOf is a tailnet machine, by Tailscale's StableNodeID: its tailnet name (MagicDNS's first label, which
// Tailscale keeps unique), its OS as Tailscale reports it, when it was last seen, and the account it is signed in
// as (its LoginName).
func peerOf(p map[string]json.RawMessage, users map[string]json.RawMessage) (Node, bool) {
	id, ok := idOf(p["ID"])
	if !ok {
		return Node{}, false
	}
	name, _, _ := strings.Cut(scrub(p["DNSName"], 253), ".")
	if name == "" {
		name = scrub(p["HostName"], 63)
	}
	n := Node{ID: id, Online: string(p["Online"]) == "true", Address: firstAddress(p["TailscaleIPs"]), Name: name, OS: scrub(p["OS"], 30)}
	// Go's zero time (year 1) means never. JavaScript's Date.parse takes more forms than RFC 3339; Tailscale writes
	// that one.
	var seen string
	if json.Unmarshal(p["LastSeen"], &seen) == nil {
		if t, err := time.Parse(time.RFC3339, seen); err == nil && t.UnixMilli() > 0 {
			n.LastSeen = t.UnixMilli()
		}
	}
	if u := object(users[js.String(p["UserID"])]); u != nil {
		n.Owner = scrub(u["LoginName"], 100)
	}
	return n, true
}

// cutOff is Tailscale's own health warnings that mean it has no working network: no relay, no coordination server,
// the network down, or a network that wants a browser sign-in.
var cutOff = regexp.MustCompile(`(?i)DERP|relay server|coordination server|network is down|network down|no network|captive|log in using your web browser`)

// ReadTailnet reads Tailscale now: `tailscale status --json` through the app's own CLI.
func ReadTailnet(d TailnetDeps) NetworkRead {
	cli := d.cli()
	if !d.exists(cli) {
		return NetworkRead{Why: WhyAbsent}
	}
	// A refused argv (never for this one) is as unreadable as a failed run.
	r, err := d.Run([]string{cli, "status", "--json"}, run.Options{LimitMs: 10_000, MaxBytes: 8_000_000})
	if err != nil {
		return NetworkRead{Why: WhyUnreadable, Detail: scrubText(err.Error(), 160)}
	}
	if r.TimedOut {
		return NetworkRead{Why: WhyTimeout}
	}
	if !r.Ok() {
		return NetworkRead{Why: WhyUnreadable, Detail: scrubText(r.Stderr, 160)}
	}
	v := object(json.RawMessage(strings.TrimSpace(r.Stdout)))
	if v == nil {
		return NetworkRead{Why: WhyNotJSON}
	}
	backend := scrub(v["BackendState"], 30)
	var peers []Node
	users := object(v["User"])
	for i, raw := range ordered(v["Peer"]) {
		if i >= 10_000 {
			break
		}
		if p := object(raw); p != nil {
			if peer, ok := peerOf(p, users); ok {
				peers = append(peers, peer)
			}
		}
	}
	me := object(v["Self"])
	var health []string
	var hs []json.RawMessage
	if json.Unmarshal(v["Health"], &hs) == nil {
		for _, h := range hs {
			health = append(health, scrub(h, 300))
		}
	}
	linked := string(me["Online"]) != "false"
	for _, h := range health {
		linked = linked && !cutOff.MatchString(h)
	}
	s := NetworkState{Running: backend == "Running", NotLinked: !linked, State: backend, Machines: peers, Self: firstAddress(me["TailscaleIPs"])}
	s.SelfID, _ = idOf(me["ID"])
	return NetworkRead{OK: true, State: s}
}

// NamesIn is each tailnet name held by one machine, lower-cased, to its address: where a paired Mac is now. Never
// nil.
func NamesIn(t NetworkState) map[string]string {
	held := map[string]string{}
	twice := map[string]bool{}
	for _, p := range t.Machines {
		if p.Address == "" || p.Name == "" {
			continue
		}
		k := strings.ToLower(p.Name)
		if _, ok := held[k]; ok {
			twice[k] = true
		}
		held[k] = p.Address
	}
	for k := range twice {
		delete(held, k)
	}
	return held
}

// Tailscale's status is read this often (one tailscale status --json), not every turn: the turns between keep the
// last read. While a failed read is in doubt (HeldUp) it is read every turn instead.
const TailscaleEveryMs = 15_000

// One read of Tailscale that fails, times out or isn't Running isn't Tailscale down: once it was up, this Mac says
// it's down (the tailscale check, the offline banner) only after this many reads in a row. The reads after a failed
// one come each turn (5 s), so this is down after 10 s of failing reads, as when every turn read it.
const TailscaleDownReads = 3

// Held is what HeldUp makes: Up folds each read in, and Doubt says the last read failed but it isn't down yet, so it
// is read again at the next turn.
type Held struct {
	mu    sync.Mutex
	reads int
	down  int  // reads in a row that found it not up
	seen  bool // up at some read since this process started
}

// HeldUp is a Held that is down after reads reads in a row that found Tailscale not up (TailscaleDownReads when
// 0).
func HeldUp(reads int) *Held {
	if reads == 0 {
		reads = TailscaleDownReads
	}
	return &Held{reads: reads}
}

// Up is whether Tailscale counts as up after this read.
func (h *Held) Up(running bool) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if running {
		h.down = 0
	} else {
		h.down++
	}
	h.seen = h.seen || running
	return running || (h.seen && h.down < h.reads)
}

func (h *Held) Doubt() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.seen && h.down > 0 && h.down < h.reads
}

// TailscaleSetup is setup's Tailscale step: Open the app, its checked installer or its App Store page, and say what
// to do there; and, once it is up, Up drops the installer.
type TailscaleSetup struct {
	Open func() string
	Up   func()
}

// TailscaleDeps is a TailnetDeps and a clock in ms; Setup is optional.
type TailscaleDeps struct {
	TailnetDeps
	Now   func() int64
	Setup *TailscaleSetup
}

type tailscale struct {
	d    TailscaleDeps
	held *Held
	mu   sync.Mutex
	// address is where it listens; last is each turn's word from Tailscale: read again every TailscaleEveryMs, or
	// at once while a failure is in doubt.
	address string
	last    *tsRead
	reads   int
}

type tsRead struct {
	at int64
	t  NetworkRead
	up bool
}

// TailscaleNetwork is Tailscale as the network: the only provider today.
func TailscaleNetwork(d TailscaleDeps) Network {
	if d.Now == nil {
		d.Now = realNow
	}
	return &tailscale{d: d, held: HeldUp(0)}
}

func (t *tailscale) Provider() string      { return "tailscale" }
func (t *tailscale) Encrypts() bool        { return true }
func (t *tailscale) TLS() bool             { return false }
func (t *tailscale) VMBlock() []string     { return TailscaleVMBlock }
func (t *tailscale) Allows(ip string) bool { return IsTailscaleAddress(ip) }
func (t *tailscale) Nearby() NetworkRead   { return ReadTailnet(t.d.TailnetDeps) }
func (t *tailscale) Reads() int            { t.mu.Lock(); defer t.mu.Unlock(); return t.reads }

// Carries is true for an address only while Tailscale is up here and lists it (WireGuard carries it); else the
// default route would.
func (t *tailscale) Carries(ip string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	l := t.last
	if l == nil || !l.up || !l.t.OK || !l.t.State.Running {
		return false
	}
	for _, p := range l.t.State.Machines {
		if p.Address == ip {
			return true
		}
	}
	return false
}

func (t *tailscale) Listen() []string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.address == "" {
		return nil
	}
	return []string{t.address}
}

func (t *tailscale) Look() Look {
	t.mu.Lock()
	again := t.last == nil || t.d.Now()-t.last.at >= TailscaleEveryMs || t.held.Doubt()
	t.mu.Unlock()
	if again {
		// The read runs outside the lock: Listen and Carries answer while it does, from the last one.
		r := ReadTailnet(t.d.TailnetDeps)
		running := r.OK && r.State.Running
		up := t.held.Up(running)
		t.mu.Lock()
		t.address = ""
		if running {
			t.address = r.State.Self
		}
		t.reads++
		t.last = &tsRead{at: t.d.Now(), t: r, up: up}
		t.mu.Unlock()
	}
	t.mu.Lock()
	r, up := t.last.t, t.last.up
	t.mu.Unlock()
	l := Look{Up: up, Online: map[string]bool{}}
	if r.OK {
		l.NotLinked = r.State.Running && r.State.NotLinked
		for _, p := range r.State.Machines {
			if p.Address != "" {
				l.Online[p.Address] = p.Online
			}
		}
		l.Names = NamesIn(r.State)
	}
	return l
}

func (t *tailscale) Health() Health {
	r := ReadTailnet(t.d.TailnetDeps)
	s := HealthNotUp
	switch {
	case r.OK && r.State.Running:
		s = HealthUp
	case !r.OK && r.Why == WhyAbsent:
		s = HealthAbsent
	}
	if s == HealthUp && t.d.Setup != nil && t.d.Setup.Up != nil {
		t.d.Setup.Up()
	}
	return s
}

func (t *tailscale) Setup() string {
	if t.d.Setup != nil && t.d.Setup.Open != nil {
		return t.d.Setup.Open()
	}
	return copy.Say("tailscale.install")
}
