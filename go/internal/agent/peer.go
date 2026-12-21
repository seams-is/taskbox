package agent

import (
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/netip"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"

	"github.com/seams-is/taskbox/go/internal/cli"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/peer"
)

// Between Macs (peer.ts): this Mac's front door (signed requests in, and the signed replies to them), its requests
// out to paired Macs, and pairing. The agent owns the model; this side reads it and sends it events.
//
// The front door does no signing work for a stranger it can't afford: a request whose signature doesn't check
// gets a plain, unsigned refusal. Signing goes through a small cap, and what an unpaired address can make this Mac
// sign through a per-address bucket. Only ids from keys this Mac knows go into the replay cache.

const (
	placeEveryMs     = 5_000
	probeMs          = 5_000
	blockedProbes    = 3
	SignsAtOnce      = 4
	PendingMax       = 4
	PairWindowMs     = 5 * 60_000
	StrangersSize    = 20
	StrangersEveryMs = 1_000
	BucketSize       = 6
	BucketEveryMs    = 10_000
	BucketsMax       = 256
	heardEveryMs     = 5_000
)

// Out is a message to seal from this Mac (peer.Out without From and At, which the agent fills in).
type Out = peer.Out

// Body is a message body read as JSON: each field raw.
type Body map[string]json.RawMessage

func bodyOf(raw json.RawMessage) Body {
	var b Body
	json.Unmarshal(raw, &b)
	if b == nil {
		b = Body{}
	}
	return b
}

// Str is a string field, and whether it is one.
func (b Body) Str(k string) (string, bool) {
	var s string
	if r := b[k]; isString(r) && json.Unmarshal(r, &s) == nil {
		return s, true
	}
	return "", false
}

// Num is a number field, and whether it is one.
func (b Body) Num(k string) (float64, bool) {
	r := b[k]
	if len(r) == 0 || r[0] == '"' || r[0] == '{' || r[0] == '[' || r[0] == 't' || r[0] == 'f' || r[0] == 'n' {
		return 0, false
	}
	var n float64
	return n, json.Unmarshal(r, &n) == nil
}

// Number is Number(v) of a field as JavaScript reads it; absent is def.
func (b Body) Number(k string, def float64) float64 {
	r, ok := b[k]
	if !ok {
		return def
	}
	if n, ok := b.Num(k); ok {
		return n
	}
	switch {
	case string(r) == "null" || string(r) == "false":
		return 0
	case string(r) == "true":
		return 1
	case isString(r):
		s, _ := b.Str(k)
		return js.Number(s)
	}
	return math.NaN()
}

// Unsigned is a refusal sent without a signature: words to show, and a code to pick the words by.
type Unsigned struct {
	Refused string `json:"refused"`
	Code    string `json:"code,omitempty"`
}

func unsigned(why, code string) Unsigned { return Unsigned{why, code} }

// olderStatus stands for a Mac on protocol 1, which this Mac can't read: nothing in it is offered or running.
func olderStatus(name string) engine.StatusAnswer {
	return engine.StatusAnswer{Name: name, Protocol: 1, Install: "installed", Admission: "open", Health: "ok", Failing: []string{}, Capacity: "full", FullKinds: []string{}, Items: []engine.StatusItem{}}
}

// unsignedOf is an unsigned refusal from the other Mac, if that's what came back: its words made safe to print.
func unsignedOf(raw json.RawMessage) (why, code string, ok bool) {
	b := bodyOf(raw)
	if len(raw) == 0 || raw[0] != '{' {
		return "", "", false
	}
	if _, has := b["m"]; has {
		return "", "", false
	}
	r, isStr := b.Str("refused")
	if !isStr {
		return "", "", false
	}
	c, _ := b.Str("code")
	if !engine.IsCode(c) {
		c = ""
	}
	return cli.Plain(js.Slice(r, 300)), c, true
}

var (
	timedOutRe = regexp.MustCompile(`(?i)timed? ?out`)
	directNoRe = regexp.MustCompile(`(?i)refused|EPERM|EHOSTUNREACH|ENETUNREACH`)
	refusedRe  = regexp.MustCompile(`(?i)refused|ECONNRESET`)
)

// UnreachedWhy is why nothing came back from a paired Mac, as a person can act on it.
func UnreachedWhy(peerName string, err error, direct bool) string {
	var code, msg string
	var u *Unreached
	var pu *peer.Unreached
	switch {
	case errors.As(err, &u):
		code, msg, direct = u.Code, u.Message, direct || u.Direct
		if u.Name == "TimeoutError" || u.Name == "AbortError" {
			return copy.Say("peer.slow", "peer", peerName)
		}
	case errors.As(err, &pu):
		code, msg, direct = pu.Code, pu.Error(), direct || pu.Direct
	case err != nil:
		msg = err.Error()
	}
	words := code + " " + msg
	if code == "NO_PIN" || code == "NOT_CARRIED" {
		return msg
	}
	if strings.Contains(code, "CERT") || strings.Contains(msg, copy.Say("tls.not-pinned")) {
		return copy.Say("peer.cert-changed", "peer", peerName)
	}
	if timedOutRe.MatchString(words) || strings.Contains(msg, "deadline exceeded") {
		return copy.Say("peer.slow", "peer", peerName)
	}
	if direct && directNoRe.MatchString(words) {
		return copy.Say("peer.refused-direct", "peer", peerName)
	}
	if refusedRe.MatchString(words) || strings.Contains(msg, "connection reset") {
		return copy.Say("peer.refused", "peer", peerName)
	}
	return copy.Say("peer.unreached", "peer", peerName)
}

// Buckets is a token bucket per address: what an unpaired address may make this Mac sign.
type Buckets struct {
	size, max int
	every     int64
	order     []string
	at        map[string]*bucket
}

type bucket struct {
	tokens int
	t      int64
}

func NewBuckets(size int, every int64, max int) *Buckets {
	return &Buckets{size: size, every: every, max: max, at: map[string]*bucket{}}
}

func (bs *Buckets) Take(address string, now int64) bool {
	b := bs.at[address]
	if b == nil {
		b = &bucket{bs.size, now}
	} else {
		bs.order = slices.DeleteFunc(bs.order, func(a string) bool { return a == address })
	}
	if refill := (now - b.t) / bs.every; refill > 0 && now >= b.t {
		b.tokens = min(bs.size, b.tokens+int(refill))
		b.t += refill * bs.every
	}
	if b.tokens >= bs.size {
		b.t = now
	}
	ok := b.tokens > 0
	if ok {
		b.tokens--
	}
	bs.at[address] = b
	bs.order = append(bs.order, address)
	if len(bs.order) > bs.max {
		delete(bs.at, bs.order[0])
		bs.order = bs.order[1:]
	}
	return ok
}

func (bs *Buckets) Held() int { return len(bs.at) }

// SignCap is at most n signatures at once. A paired Mac's reply waits its turn; a stranger's is dropped.
type SignCap struct {
	l       *Loop
	n, busy int
	waiting []*Future[struct{}]
	Signs   int
}

func (c *SignCap) Run(f func() (Envelope, error), wait bool) (Envelope, error, bool) {
	if c.busy >= c.n {
		if !wait {
			return Envelope{}, nil, false
		}
		w := NewFuture[struct{}](c.l)
		c.waiting = append(c.waiting, w)
		w.Wait() // the slot is handed over: busy stays as it is
	} else {
		c.busy++
	}
	defer func() {
		if len(c.waiting) > 0 {
			next := c.waiting[0]
			c.waiting = c.waiting[1:]
			next.Resolve(struct{}{})
		} else {
			c.busy--
		}
	}()
	c.Signs++
	e, err := f()
	return e, err, true
}

type pending struct {
	theirKey, theirPerson, address, theirCommit, myNonce string
	at                                                   int64
	name, cert                                           string
}

// Sent is a message's answer from a paired Mac: ok, the key that signed it and its body; or why not.
// unsent: this Mac couldn't sign it, so it never left.
type Sent struct {
	OK                          bool
	Key                         string
	Body                        Body
	Raw                         json.RawMessage // Body as it came, keys in order
	Why, Code                   string
	Unreached, Unsigned, Unsent bool
}

// Peers is this Mac's side of everything between Macs.
type Peers struct {
	a         *Agent
	seen      *peer.Seen
	pending   map[string]*pending
	Buckets   *Buckets
	Strangers *Buckets
	Cap       *SignCap
	// What each paired Mac said it answers, at its last status read; nil: it didn't say, so it's older.
	Ops      map[string][]string
	online   map[string]bool
	TLS      *peer.Statement
	openTill int64
	OnWindow func()

	proving  map[string]bool
	unproven map[string]string
	reading  map[string]*Future[string]
	again    map[string]*Future[string]
	timedOut map[string]*timeouts
	handing  map[string]bool
}

type timeouts struct {
	since int64
	n     int
}

func newPeers(a *Agent) *Peers {
	return &Peers{a: a, seen: peer.NewSeen(peer.SeenMax), pending: map[string]*pending{}, Buckets: NewBuckets(BucketSize, BucketEveryMs, BucketsMax),
		Strangers: NewBuckets(StrangersSize, StrangersEveryMs, 1), Cap: &SignCap{l: a.l, n: SignsAtOnce}, Ops: map[string][]string{}, online: map[string]bool{},
		proving: map[string]bool{}, unproven: map[string]string{}, reading: map[string]*Future[string]{}, again: map[string]*Future[string]{}, timedOut: map[string]*timeouts{}, handing: map[string]bool{}}
}

// OpenToPairing: the person has Add a Mac open here, or taskbox pair waiting.
func (ps *Peers) OpenToPairing() {
	was := ps.OpenForPairing()
	ps.openTill = ps.a.Now() + PairWindowMs
	if !was && ps.OnWindow != nil {
		ps.OnWindow()
	}
}

func (ps *Peers) OpenForPairing() bool { return ps.a.Now() < ps.openTill }

// DirectInUse: a Mac is paired directly, the window is open, or a pairing begun on it still waits.
func (ps *Peers) DirectInUse() bool {
	if ps.OpenForPairing() {
		return true
	}
	for _, p := range ps.Paired() {
		if _, ok := ps.a.Shell.Certs[p]; ok {
			return true
		}
	}
	for _, p := range ps.pending {
		if p.cert != "" {
			return true
		}
	}
	return false
}

func (ps *Peers) direct(address, peerID string) bool {
	if _, ok := ps.a.Shell.Certs[peerID]; peerID != "" && ok {
		return true
	}
	return ps.a.d.Transport.TLS(HostOf(address))
}

func (ps *Peers) me() string                        { return ps.a.Model.Self.ID }
func (ps *Peers) myName() string                    { return ps.a.Model.Self.Name }
func (ps *Peers) nameOf(id string) string           { return engine.NameOf(ps.a.Model, id) }
func (ps *Peers) machine(id string) *engine.Machine { return ps.a.Model.Machines.At(id) }

func (ps *Peers) Paired() []string {
	var out []string
	for p := range ps.a.Model.Machines.Values() {
		if p.State == "ready" {
			out = append(out, p.ID)
		}
	}
	return out
}

func is4(h string) bool {
	a, err := netip.ParseAddr(h)
	return err == nil && a.Is4()
}

// Saw is each turn's read of the network: which addresses are online, and each name's one address.
func (ps *Peers) Saw(online map[string]bool, names map[string]string) {
	ps.online = online
	if names == nil {
		return
	}
	for _, p := range ps.Paired() {
		cur := ps.a.Shell.Addresses[p]
		at := names[strings.ToLower(ps.nameOf(p))]
		_, pinned := ps.a.Shell.Certs[p]
		_, listed := online[HostOf(cur)]
		if cur == "" || at == "" || pinned || !is4(HostOf(cur)) || listed || HostOf(cur) == at {
			continue
		}
		ps.a.l.Go(func() { ps.proveMove(p, cur, at) })
	}
}

func (ps *Peers) proveMove(p, cur, at string) {
	if ps.proving[p] {
		return
	}
	ps.proving[p] = true
	defer delete(ps.proving, p)
	r := ps.Send(p, "status", js.Obj{}, at)
	if !r.OK || ps.a.Shell.Addresses[p] != cur {
		if ps.unproven[p] != at {
			ps.a.logAt(copy.Say("peer.move-unproven", "peer", ps.nameOf(p), "at", at), "warn")
		}
		ps.unproven[p] = at
		return
	}
	delete(ps.unproven, p)
	ps.a.Shell.Addresses[p] = at
	ps.a.log(copy.Say("peer.moved", "peer", ps.nameOf(p), "at", at, "old", HostOf(cur)))
	ps.a.Persist(ps.a.Model)
}

func (ps *Peers) offline(p string) bool {
	at := ps.a.Shell.Addresses[p]
	on, listed := ps.online[HostOf(at)]
	return at != "" && listed && !on
}

// Announce tells every paired Mac what changed here.
func (ps *Peers) Announce(what string) {
	var fs []*Future[Sent]
	for _, p := range ps.Paired() {
		fs = append(fs, Spawn(ps.a.l, func() Sent { return ps.Send(p, "announce", js.Obj{{K: "what", V: what}}, "") }))
	}
	All(fs)
}

// signWith seals a message from this Mac, now.
func (a *Agent) signWith(m Out) (Envelope, error) {
	m.From, m.At = a.Model.Self.ID, a.Now()
	return peer.Seal(a.d.Key, m)
}

func idOf(e Envelope) string {
	var m struct {
		ID string `json:"id"`
	}
	json.Unmarshal([]byte(e.M), &m)
	return m.ID
}

func (ps *Peers) keyOfPeer(p string) func(peer.Message) string {
	return func(peer.Message) string {
		if m := ps.machine(p); m != nil {
			return m.Key
		}
		return ""
	}
}

// Send sends one signed message to a ready machine and opens its reply, signed by the key pinned for it.
// to: another address to send it to than the one kept for that machine (a move being proved).
func (ps *Peers) Send(p, kind string, body any, to string) Sent {
	name := ps.nameOf(p)
	address := to
	if address == "" {
		address = ps.a.Shell.Addresses[p]
	}
	if address == "" {
		return Sent{Why: copy.Say("peer.where", "peer", name)}
	}
	env, err := ps.a.signWith(Out{Kind: kind, To: p, Body: body})
	if err != nil {
		return Sent{Unsent: true, Why: err.Error()}
	}
	id := idOf(env)
	raw, err := ps.a.d.Transport.Post(address, env, ReadTimeoutMs, ps.a.Shell.Certs[p])
	if err != nil {
		return Sent{Unreached: true, Why: UnreachedWhy(name, err, ps.direct(address, p))}
	}
	if why, code, ok := unsignedOf(raw); ok {
		return Sent{Unsigned: true, Why: why, Code: code}
	}
	if e, ok := peer.EnvelopeOf(raw); ok {
		if signer := peer.SignedBy(e); signer != "" && engine.MachineID(signer) != p {
			return Sent{Why: copy.Say("peer.other-machine", "peer", name, "me", ps.myName())}
		}
	}
	o := peer.Open(raw, ps.me(), ps.a.Now(), ps.keyOfPeer(p), ps.nameOf)
	if !o.OK {
		return Sent{Why: copy.Say("peer.answer", "peer", name, "why", o.Why)}
	}
	if o.M.Kind != "reply" || o.M.Re != id || o.M.From != p {
		return Sent{Why: copy.Say("peer.wrong-answer", "peer", name)}
	}
	b := bodyOf(o.M.Body)
	if why, code, ok := refusal(b); ok {
		if code == "not-shared" {
			why = copy.Say("peer.not-shared", "mac", name)
		}
		return Sent{Why: why, Code: code}
	}
	return Sent{OK: true, Key: o.Key, Body: b, Raw: o.M.Body}
}

// AnswerOf reads a paired Mac's signed answer to env (an upload or outputs request) as ok or its reason.
func (ps *Peers) AnswerOf(p string, env Envelope, raw json.RawMessage) OpResult {
	if why, code, ok := unsignedOf(raw); ok {
		return OpResult{Why: why, Code: code}
	}
	o := peer.Open(raw, ps.me(), ps.a.Now(), ps.keyOfPeer(p), ps.nameOf)
	if !o.OK {
		return OpResult{Why: copy.Say("peer.answer", "peer", ps.nameOf(p), "why", o.Why)}
	}
	if o.M.Kind != "reply" || o.M.Re != idOf(env) || o.M.From != p {
		return OpResult{Why: copy.Say("peer.wrong-answer", "peer", ps.nameOf(p))}
	}
	b := bodyOf(o.M.Body)
	if why, code, ok := refusal(b); ok {
		return OpResult{Why: why, Code: code}
	}
	return OpResult{OK: true, Body: b}
}

// ReadPeers reads each paired Mac's status, every 15 s.
func (ps *Peers) ReadPeers() {
	ps.a.Handovers()
	var fs []*Future[string]
	for _, p := range ps.Paired() {
		if f, ok := ps.reading[p]; ok {
			fs = append(fs, f)
		} else {
			fs = append(fs, ps.readPeerFuture(p))
		}
	}
	All(fs)
}

// ReadPeer reads one paired Mac now: why it couldn't be read, if it couldn't.
func (ps *Peers) ReadPeer(p string) string { return ps.readPeerFuture(p).Wait() }

func (ps *Peers) readPeerFuture(p string) *Future[string] {
	if going, ok := ps.reading[p]; ok {
		if next, ok := ps.again[p]; ok {
			return next
		}
		next := Spawn(ps.a.l, func() string {
			going.Wait()
			delete(ps.again, p)
			return ps.readPeerFuture(p).Wait()
		})
		ps.again[p] = next
		return next
	}
	var f *Future[string]
	f = Spawn(ps.a.l, func() string {
		defer func() {
			if ps.reading[p] == f {
				delete(ps.reading, p)
			}
		}()
		return ps.readOnce(p)
	})
	ps.reading[p] = f
	return f
}

// Blocked is the port a paired Mac's connects keep timing out at, once said blocked.
func (ps *Peers) Blocked(p string) (int64, bool) {
	t := ps.timedOut[p]
	at := ps.a.Shell.Addresses[p]
	if t != nil && at != "" && t.n >= blockedProbes && ps.a.Now()-t.since >= engine.STALE_MS {
		return int64(PortOf(at)), true
	}
	return 0, false
}

func (ps *Peers) probe(p string, unreached bool) {
	at := ps.a.Shell.Addresses[p]
	m := ps.machine(p)
	_, pinned := ps.a.Shell.Certs[p]
	worth := unreached && at != "" && ps.online[HostOf(at)] && !pinned && !(m != nil && m.Read != nil && m.Read.Status.Sleeps)
	r := "open"
	if worth {
		r = ps.a.d.Transport.Probe(at, probeMs)
	}
	if r != "timeout" {
		delete(ps.timedOut, p)
		return
	}
	t := ps.timedOut[p]
	if t == nil {
		t = &timeouts{since: ps.a.Now()}
		ps.timedOut[p] = t
	}
	t.n++
}

var (
	isntPairedRe = regexp.MustCompile(`isn't paired with`)
	notForHereRe = regexp.MustCompile(`not a taskbox message for this Mac`)
)

func (ps *Peers) readOnce(p string) string {
	r := ps.Send(p, "status", js.Obj{}, "")
	ps.probe(p, !r.OK && r.Unreached)
	if !r.OK {
		if port, ok := ps.Blocked(p); ok {
			return copy.Say("mac.port-blocked", "mac", ps.nameOf(p), "port", strconv.FormatInt(port, 10))
		}
		removed := isntPairedRe.MatchString(r.Why)
		if r.Code != "" {
			removed = r.Code == "not-paired"
		}
		if removed && !r.Unreached && !r.Unsigned && !r.Unsent {
			ps.a.Apply(&engine.Event{Type: "peer-removed", Peer: p})
		}
		unread := notForHereRe.MatchString(r.Why)
		if r.Code != "" {
			unread = r.Code == "not-for-here"
		}
		if m := ps.machine(p); unread && r.Unsigned && m != nil && m.State == "ready" {
			s := olderStatus(ps.nameOf(p))
			ps.a.Apply(&engine.Event{Type: "peer-answered", Peer: p, Protocol: 1, Status: &s})
		}
		return r.Why
	}
	protocol, _ := r.Body.Num("protocol")
	var ops []string
	var opsRaw []json.RawMessage
	if json.Unmarshal(r.Body["ops"], &opsRaw) == nil && opsRaw != nil {
		ops = []string{}
		for _, o := range opsRaw {
			var s string
			if isString(o) && json.Unmarshal(o, &s) == nil {
				ops = append(ops, s)
			}
		}
		ps.Ops[p] = ops
	} else {
		ps.Ops[p] = nil
	}
	s, ok := statusOf(r.Body["status"])
	if !ok {
		ps.a.logAt(copy.Say("peer.status-unread", "peer", ps.nameOf(p)), "warn")
		return copy.Say("peer.status-unread", "peer", ps.nameOf(p))
	}
	ps.a.Apply(&engine.Event{Type: "peer-answered", Peer: p, Protocol: int64(protocol), Status: s})
	if m := ps.machine(p); m != nil && m.Handover == "due" {
		ps.a.l.Go(func() { ps.handOver(p) })
	}
	return ""
}

// statusOf reads a status answer: an object with a name and items; one that doesn't decode is not one.
func statusOf(raw json.RawMessage) (*engine.StatusAnswer, bool) {
	b := bodyOf(raw)
	if len(raw) == 0 || raw[0] != '{' {
		return nil, false
	}
	if _, ok := b.Str("name"); !ok {
		return nil, false
	}
	if it := b["items"]; len(it) == 0 || it[0] != '[' {
		return nil, false
	}
	var s engine.StatusAnswer
	if json.Unmarshal(raw, &s) != nil {
		return nil, false
	}
	return &s, true
}

func (ps *Peers) handOver(p string) {
	var h *Handover
	if ps.a.d.Handover != nil {
		h = ps.a.d.Handover()
	}
	mine := ps.a.MyPerson()
	ops, said := ps.Ops[p]
	if h == nil || h.State != "made" || mine == "" || ps.handing[p] || !said || !slices.Contains(ops, "hand-over") {
		return
	}
	ps.handing[p] = true
	defer delete(ps.handing, p)
	r := ps.Send(p, "command", js.Obj{{K: "event", V: js.Obj{{K: "type", V: "hand-over"}, {K: "peer", V: ps.me()}, {K: "old", V: h.Old}, {K: "new", V: mine}, {K: "sig", V: h.Sig}}}}, "")
	if r.OK {
		ps.a.Apply(&engine.Event{Type: "handover-taken", Peer: p})
		ps.a.log(copy.Say("peer.took-key", "peer", ps.nameOf(p)))
		ps.a.Handovers()
	} else if !r.Unreached && !r.Unsigned && !r.Unsent && r.Code != "busy" && r.Code != "still-pairing" {
		ps.a.Notice(copy.Say("handover.refused", "mac", ps.nameOf(p), "why", r.Why))
		ps.a.Apply(&engine.Event{Type: "handover-due", Peer: p, Lost: true})
	}
}

// Remote is a command for a paired Mac, signed here. A placement whose reply is lost is retried with the same id
// for 2 min. One for a Mac the network says is offline fails at once.
func (ps *Peers) Remote(p string, body json.RawMessage, proof, payload json.RawMessage, token *string) Answer {
	if ps.offline(p) {
		return Answer{Why: copy.Say("peer.offline", "peer", ps.nameOf(p))}
	}
	var ev struct {
		Type string `json:"type"`
		Item *struct {
			ID string `json:"id"`
		} `json:"item"`
	}
	json.Unmarshal(body, &ev)
	until := ps.a.Now() + PlaceRetryMs
	msg := js.Obj{{K: "event", V: body}}
	if proof != nil {
		msg = append(msg, js.KV{K: "proof", V: proof})
	}
	if payload != nil {
		msg = append(msg, js.KV{K: "payload", V: payload})
	}
	if token != nil {
		msg = append(msg, js.KV{K: "token", V: *token})
	}
	for {
		r := ps.Send(p, "command", msg, "")
		if r.OK {
			ps.a.l.Go(func() { ps.ReadPeer(p) })
			var fired []string
			json.Unmarshal(r.Body["fired"], &fired)
			s, _ := statusOf(r.Body["status"])
			return Answer{OK: true, Fired: fired, Status: s, Address: HostOf(ps.a.Shell.Addresses[p])}
		}
		if !r.Unreached || ev.Type != "submit" || ps.a.Now() >= until {
			if r.Unreached && ev.Type == "submit" && ev.Item != nil {
				return Answer{Unsure: true, Why: copy.Say("peer.unsure", "peer", ps.nameOf(p), "id", ev.Item.ID)}
			}
			return Answer{Why: r.Why, Code: r.Code}
		}
		f, _ := Sleep(ps.a.l, ps.a.d.Clock, placeEveryMs)
		f.Wait()
	}
}

// --- In ---

// Hello is what an unpaired Mac may read. direct: asked on the direct path, by anyone on this network.
func (ps *Peers) Hello(direct bool) js.Obj {
	s := engine.Status(ps.a.Model, ps.a.Now())
	o := js.Obj{{K: "taskbox", V: 1}, {K: "id", V: ps.me()}, {K: "name", V: ps.myName()}, {K: "protocol", V: engine.PROTOCOL}, {K: "install", V: s.Install}}
	if s.Setup != nil {
		o = append(o, js.KV{K: "setup", V: s.Setup})
	}
	if direct {
		if ps.TLS != nil && ps.OpenForPairing() {
			o = append(o, js.KV{K: "tls", V: ps.TLS})
		}
		return o
	}
	return append(o, js.KV{K: "ops", V: OPS}, js.KV{K: "version", V: ps.a.Model.Install.Version})
}

type said func(body js.Obj, key string) any

type openedMsg struct {
	reply any
	m     peer.Message
	body  Body
	key   string
	say   said
}

var trailingPort = regexp.MustCompile(`:(\d+)$`)
var bracketed = regexp.MustCompile(`^\[.*\]`)

// Receive is a request on /v1, from the address it came from.
func (ps *Peers) Receive(raw json.RawMessage, from string) any {
	r := ps.opened(raw, from, true)
	if r.reply != nil {
		return r.reply
	}
	cur := ps.a.Shell.Addresses[r.m.From]
	_, pinned := ps.a.Shell.Certs[r.m.From]
	if m := ps.machine(r.m.From); cur != "" && pinned && m != nil && m.State == "ready" && HostOf(cur) != from && ps.a.d.Transport.TLS(from) {
		to := from
		if pm := trailingPort.FindStringSubmatch(bracketed.ReplaceAllString(cur, "")); pm != nil {
			to = from + ":" + pm[1]
		}
		ps.a.l.Go(func() { ps.proveMove(r.m.From, cur, to) })
	}
	return ps.answer(r, from)
}

// ReceiveUpload is a paired Mac's code, streamed beside its signed "upload" message; the signed reply.
func (ps *Peers) ReceiveUpload(raw json.RawMessage, body io.Reader) any {
	r := ps.opened(raw, "", false)
	if r.reply != nil {
		return r.reply
	}
	if r.m.Kind != "upload" {
		return r.say(js.Obj{{K: "refused", V: copy.Say("peer.not-upload")}}, "")
	}
	in, why := ps.a.Incoming(r.m.From, r.body["size"], r.body["sha256"])
	if in == nil {
		return r.say(js.Obj{{K: "refused", V: why}}, "")
	}
	if err := Outside(ps.a.l, func() error { return in.Stream(body) }); err != nil {
		in.Abort()
		return r.say(js.Obj{{K: "refused", V: copy.Say("peer.code-stopped", "why", err.Error())}}, "")
	}
	if why := in.Finish(); why != "" {
		return r.say(js.Obj{{K: "refused", V: why}}, "")
	}
	return r.say(js.Obj{}, "")
}

// ReceiveDownload is a paired Mac asking for an item's outputs: the signed reply naming their size and sha256,
// and the file to send ("" for none).
func (ps *Peers) ReceiveDownload(raw json.RawMessage) (any, string) {
	r := ps.opened(raw, "", false)
	if r.reply != nil {
		return r.reply, ""
	}
	id, ok := r.body.Str("id")
	if r.m.Kind != "outputs" || !ok {
		return r.say(js.Obj{{K: "refused", V: copy.Say("peer.not-outputs")}}, ""), ""
	}
	o := ps.a.OutputsOf(id, r.m.From)
	if !o.OK {
		return r.say(js.Obj{{K: "refused", V: o.Why}}, ""), ""
	}
	h := Await(ps.a.l, func() hashed { n, s, err := HashFile(o.File); return hashed{n, s, err} })
	if h.err != nil {
		return r.say(js.Obj{{K: "refused", V: h.err.Error()}}, ""), ""
	}
	b := js.Obj{{K: "size", V: h.n}, {K: "sha256", V: h.h}}
	if o.Private {
		b = append(b, js.KV{K: "private", V: true})
	}
	return r.say(b, ""), o.File
}

// signed signs a reply. A known key's waits its turn under the cap; a stranger's is signed only if its address has
// a token left and a slot is free, else nil.
func (ps *Peers) signed(m Out, stranger string, isStranger bool) any {
	if isStranger && (!ps.Buckets.Take(stranger, ps.a.Now()) || ps.direct(stranger, "") && !ps.Strangers.Take("", ps.a.Now())) {
		return nil
	}
	e, err, ok := ps.Cap.Run(func() (Envelope, error) { return ps.a.signWith(m) }, !isStranger)
	if !ok || err != nil {
		return nil
	}
	return e
}

// peerPeek is a message read before its signature is checked.
type peerPeek struct {
	V      json.RawMessage `json:"v"`
	Kind   string          `json:"kind"`
	From   json.RawMessage `json:"from"`
	ID     string          `json:"id"`
	fromS  string
	fromOK bool
}

func noBody(why, code string) js.Obj { return optS(js.Obj{{K: "refused", V: why}}, "code", code) }

// opened: an envelope opened, checked fresh, and from a Mac this one has paired with; or the refusal to send back.
// from: the address it came from, on /v1 only (v1 true).
func (ps *Peers) opened(raw json.RawMessage, from string, v1 bool) openedMsg {
	me := ps.me()
	var peek *peerPeek
	if e, ok := peer.EnvelopeOf(raw); ok {
		var p peerPeek
		if json.Unmarshal([]byte(e.M), &p) == nil {
			var s string
			if isString(p.From) && json.Unmarshal(p.From, &s) == nil {
				p.fromS, p.fromOK = s, true
			}
			peek = &p
		}
	}
	keyOf := func(m peer.Message) string {
		switch m.Kind {
		case "pair-ask":
			if e, ok := peer.EnvelopeOf(raw); ok && m.Key != "" && m.Key == peer.SignedBy(e) {
				return m.Key
			}
			return ""
		case "pair-reveal":
			if p := ps.pending[m.From]; p != nil {
				return p.theirKey
			}
			return ""
		}
		p := ps.machine(m.From)
		switch {
		case p == nil:
			return ""
		case p.State == "ready":
			return p.Key
		case p.State == "requested":
			return p.AskedKey
		}
		return ""
	}
	o := peer.Open(raw, me, ps.a.Now(), keyOf, ps.nameOf)
	msg := func(body any) Out { return Out{Kind: "reply", To: peek.fromS, Re: peek.ID, Body: body} }
	if !o.OK {
		if o.Code == "not-for-here" && peek != nil && string(peek.V) == "1" && peek.fromOK && !engine.IsMachineID(peek.fromS) {
			return openedMsg{reply: unsigned(copy.Say("wire.newer-here", "me", ps.myName()), "not-for-here")}
		}
		if o.Code == "not-paired" && peek != nil && peek.Kind == "pair-reveal" {
			return openedMsg{reply: unsigned(copy.Say("pair.expired", "peer", ps.myName()), "not-paired")}
		}
		if o.Code == "not-paired" && v1 && !ps.direct(from, "") {
			if env := ps.signed(msg(noBody(o.Why, o.Code)), from, true); env != nil {
				return openedMsg{reply: env}
			}
		}
		return openedMsg{reply: unsigned(o.Why, o.Code)}
	}
	m := o.M
	if m.Kind != "pair-ask" {
		switch ps.seen.Fresh(m.ID, ps.a.Now()) {
		case "used":
			return openedMsg{reply: unsigned(copy.Say("peer.replayed"), "replayed")}
		case "full":
			return openedMsg{reply: unsigned(copy.Say("peer.busy", "me", ps.myName()), "busy")}
		}
	}
	reply := func(body js.Obj, key string) any {
		out := msg(body)
		out.Key = key
		return ps.signed(out, "", false)
	}
	if p := ps.machine(m.From); m.Kind != "pair-ask" && m.Kind != "pair-reveal" && p != nil && p.State == "requested" {
		return openedMsg{reply: reply(noBody(copy.Say("peer.still-pairing", "me", ps.myName(), "peer", ps.nameOf(m.From)), "still-pairing"), "")}
	}
	ps.hear(m.From)
	return openedMsg{m: m, body: bodyOf(m.Body), key: o.Key, say: reply}
}

func (ps *Peers) hear(p string) {
	m := ps.machine(p)
	if m == nil || m.State != "ready" || m.Read == nil || ps.a.Now()-deref(m.Read.Heard) < heardEveryMs {
		return
	}
	ps.a.Apply(&engine.Event{Type: "peer-heard", Peer: p})
}

// DecodeCommand reads a command event as sent: an object with a type, decoded whole; ok false for anything else,
// which the caller refuses as bad-request.
func DecodeCommand(raw json.RawMessage) (engine.Event, bool) {
	var e engine.Event
	b := bodyOf(raw)
	if len(raw) == 0 || raw[0] != '{' {
		return e, false
	}
	if _, ok := b.Str("type"); !ok {
		return e, false
	}
	if json.Unmarshal(raw, &e) != nil {
		return engine.Event{}, false
	}
	return e, true
}

func (ps *Peers) answer(r openedMsg, from string) any {
	me := ps.myName()
	a := ps.a
	m := r.m
	b := r.body
	reply := func(o js.Obj) any { return r.say(o, "") }
	peerName := ps.nameOf(m.From)
	pm := ps.machine(m.From)
	paired := pm != nil && pm.State == "ready"
	notPaired := func() any { return reply(noBody(copy.Say("peer.not-paired", "me", me), "not-paired")) }
	shares := a.Model.Settings.Offers.Diagnostics
	refused := func(why string) js.Obj { return js.Obj{{K: "refused", V: why}} }
	switch m.Kind {
	case "status":
		return reply(js.Obj{{K: "protocol", V: engine.PROTOCOL}, {K: "ops", V: OPS}, {K: "status", V: engine.Status(a.Model, a.Now())}})
	case "command":
		ev, ok := DecodeCommand(b["event"])
		if !ok {
			return reply(noBody(copy.Say("peer.not-command"), "bad-request"))
		}
		ev.By = &engine.By{Machine: m.From, Key: r.key, At: int64(m.At)}
		var token *string
		if t, ok := b.Str("token"); ok {
			token = &t
		}
		ans := a.Command(&ev, rawOrNil(b["proof"]), rawOrNil(b["payload"]), token)
		if ans.OK {
			return reply(js.Obj{{K: "fired", V: ans.Fired}, {K: "status", V: ans.Status}})
		}
		return reply(noBody(ans.Why, ans.Code))
	case "read-log":
		if !paired {
			return notPaired()
		}
		if _, has := b["id"]; !has {
			if !shares {
				return reply(noBody(copy.Say("peer.not-shared", "mac", me), "not-shared"))
			}
			var want LogWant
			if s, ok := b.Num("since"); ok {
				t := int64(s)
				want.Since = &t
			} else if off, ok := b.Num("offset"); ok && string(b["follow"]) == "true" {
				o := int64(off)
				want.Offset = &o
			} else {
				n := 100
				if l, ok := b.Num("lines"); ok {
					n = int(math.Max(1, math.Min(1000, l)))
				}
				want.Lines = &n
			}
			if want.Offset == nil {
				a.d.Log(copy.Say("peer.read-log", "peer", peerName), "info", js.Obj{{K: "peer", V: peerName}})
			}
			got := a.OwnLog(want, string(b["json"]) == "true")
			o := js.Obj{{K: "tail", V: got.Text}, {K: "end", V: got.End}}
			if got.Cut {
				o = append(o, js.KV{K: "cut", V: true})
			}
			return reply(o)
		}
		id, ok := b.Str("id")
		if !ok {
			return reply(noBody(copy.Say("peer.not-log"), "bad-request"))
		}
		c := a.LogWhen(id, b.Number("offset", 0), m.From, string(b["streams"]) == "true", b.Number("wait", 0))
		if c.OK {
			return reply(c.obj())
		}
		return reply(refused(c.Why))
	case "items":
		if !paired {
			return notPaired()
		}
		var q map[string]any
		json.Unmarshal(m.Body, &q)
		items, next := engine.History(a.Model, a.Now(), engine.HistoryQueryOf(q))
		o := js.Obj{{K: "items", V: items}}
		if next != nil {
			o = append(o, js.KV{K: "next", V: js.Obj{{K: "since", V: next.Since}, {K: "id", V: next.ID}}})
		}
		return reply(o)
	case "outputs-got":
		if !paired {
			return notPaired()
		}
		id := "undefined"
		if raw, has := b["id"]; has && string(raw) != "null" {
			id = js.String(raw)
		} else {
			id = ""
		}
		if s := a.OutputsGot(id, m.From); !s.OK {
			return reply(refused(s.Why))
		}
		return reply(js.Obj{})
	case "restart":
		if !paired {
			return notPaired()
		}
		s := a.Restart(m.From, string(b["now"]) == "true")
		if s.OK {
			return reply(js.Obj{{K: "said", V: s.Said}})
		}
		return reply(refused(s.Why))
	case "about", "vm-list", "vm-stop":
		if !paired {
			return notPaired()
		}
		switch m.Kind {
		case "about":
			a.d.Log(copy.Say("peer.read-about", "peer", peerName), "info", js.Obj{{K: "peer", V: peerName}})
			_, raw := a.About()
			if shares {
				return reply(js.Obj{{K: "about", V: raw}})
			}
			o, _ := orderedObject(raw)
			o = slices.DeleteFunc(o, func(kv js.KV) bool { return kv.K == "telemetry" })
			return reply(js.Obj{{K: "about", V: o}, {K: "code", V: "not-shared"}})
		case "vm-list":
			a.log(copy.Say("peer.listed-vms", "peer", peerName))
			return reply(js.Obj{{K: "vms", V: a.VMsFor(m.From, nil)}})
		}
		vm := ""
		if raw, has := b["vm"]; has && string(raw) != "null" {
			vm = js.String(raw)
		}
		s := a.StopVM(vm, &engine.By{Machine: m.From, Key: r.key, At: int64(m.At)})
		if s.OK {
			return reply(js.Obj{{K: "said", V: s.Said}})
		}
		return reply(refused(s.Why))
	case "update":
		if !paired {
			return notPaired()
		}
		a.log(copy.Say("peer.asked-update", "peer", peerName))
		var res js.Obj
		if a.d.Update != nil {
			res = a.d.Update()
		} else {
			res = js.Obj{{K: "ok", V: false}, {K: "why", V: copy.Say("peer.no-self-update", "me", me)}}
		}
		ok := false
		why := ""
		for _, kv := range res {
			if kv.K == "ok" {
				ok = kv.V == true
			}
			if kv.K == "why" {
				why = toString(kv.V)
			}
		}
		if ok {
			a.Notice(copy.Say("peer.update-notice", "peer", peerName))
			return reply(res)
		}
		return reply(refused(why))
	case "announce":
		what, _ := b.Str("what")
		switch what {
		case "removed":
			a.Apply(&engine.Event{Type: "peer-removed", Peer: m.From})
		case "stopped":
			if s, ok := statusOf(b["status"]); ok && paired {
				s.Stopped = true
				protocol := int64(engine.PROTOCOL)
				if pm.Read != nil {
					protocol = pm.Read.Protocol
				}
				a.Apply(&engine.Event{Type: "peer-answered", Peer: m.From, Protocol: protocol, Status: s})
			}
		default:
			a.l.Go(func() { ps.ReadPeer(m.From) })
		}
		return reply(js.Obj{})
	case "tell":
		id := js.Slice(jsStringOf(b["id"]), 64)
		text := js.Slice(jsStringOf(b["text"]), 200)
		a.Apply(&engine.Event{Type: "peer-told", Peer: m.From, ID: id, Text: engine.ReasonText(text, peerName, peerName)})
		return reply(js.Obj{})
	case "pair-ask":
		return ps.asked(m, b, r.key, from)
	case "pair-reveal":
		p := ps.pending[m.From]
		nonce, ok := b.Str("nonce")
		if !ok || peer.Commit(Ident(p.theirKey, p.theirPerson), nonce) != p.theirCommit {
			return unsigned(copy.Say("pair.broken-promise"), "bad-request")
		}
		c := peer.Code(peer.Side{Key: Ident(p.theirKey, p.theirPerson), Nonce: nonce}, peer.Side{Key: Ident(a.d.Key.Key(), a.MyPerson()), Nonce: p.myNonce})
		res := a.Apply(&engine.Event{Type: "pair-asked", Peer: m.From, Name: p.name, Code: c, Key: p.theirKey, Person: p.theirPerson})
		if res.Refused != nil {
			delete(ps.pending, m.From)
			return unsigned(res.Refused.Why, res.Refused.Code)
		}
		if env := ps.signed(Out{Kind: "reply", To: m.From, Re: m.ID, Body: js.Obj{}}, from, true); env != nil {
			return env
		}
		return unsigned(copy.Say("peer.busy", "me", me), "busy")
	}
	return reply(noBody(copy.Say("peer.not-taken", "kind", m.Kind, "me", me), "unknown-request"))
}

// jsStringOf is String(v) of a JSON value: "undefined" for none.
func jsStringOf(raw json.RawMessage) string {
	if raw == nil {
		return "undefined"
	}
	return js.String(raw)
}

func rawOrNil(r json.RawMessage) json.RawMessage {
	if len(r) == 0 {
		return nil
	}
	return r
}

// drop ends an ask to this Mac under way: its code and prompt go.
func (ps *Peers) drop(p string) {
	q := ps.pending[p]
	delete(ps.pending, p)
	if m := ps.machine(p); q != nil && m != nil && m.State == "requested" && m.AskedKey == q.theirKey {
		ps.a.Local(engine.Event{Type: "cancel-pairing", Peer: p}, nil, nil, nil)
	}
}

var commitRe = regexp.MustCompile(`^[0-9a-f]{64}$`)
var nonceRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

// asked: another machine asks to pair. One ask per address at a time, and every refusal unsigned.
func (ps *Peers) asked(m peer.Message, b Body, key, from string) any {
	me := ps.myName()
	a := ps.a
	cm, ok := b.Str("commit")
	if !ok || !commitRe.MatchString(cm) {
		return unsigned(copy.Say("pair.not-request"), "bad-request")
	}
	name := m.From
	if n, ok := b.Str("name"); ok && js.Trim(n) != "" {
		name = cli.Plain(js.Slice(js.Trim(n), 64))
	}
	direct := ps.direct(from, "")
	if !ps.OpenForPairing() {
		return unsigned(copy.Say("pair.not-open", "me", me), "not-for-here")
	}
	if q := ps.pending[m.From]; q != nil && q.theirCommit != "" {
		delete(ps.pending, m.From)
		if p := ps.machine(m.From); p != nil && p.State == "requested" {
			a.Local(engine.Event{Type: "cancel-pairing", Peer: m.From}, nil, nil, nil)
		}
		a.log(copy.Say("pair.asked-again", "peer", name))
	}
	for _, q := range ps.pending {
		if q.theirCommit != "" && q.address == from {
			return unsigned(copy.Say("pair.busy", "me", me), "pairing-busy")
		}
	}
	if _, has := ps.pending[m.From]; has {
		return unsigned(copy.Say("pair.busy", "me", me), "pairing-busy")
	}
	if p := ps.machine(m.From); p != nil && p.State != "released" {
		return unsigned(copy.Say("pair.busy", "me", me), "pairing-busy")
	}
	var theirPersonAny any
	json.Unmarshal(b["person"], &theirPersonAny)
	if peer.SkKeyProblem(theirPersonAny) != "" {
		return unsigned(copy.Say("pair.no-their-key", "peer", name), "no-approval-key")
	}
	theirPerson, _ := theirPersonAny.(string)
	mine := a.MyPerson()
	if mine == "" {
		return unsigned(copy.Say("pair.no-my-key", "me", me), "no-approval-key")
	}
	if !ps.Buckets.Take(from, a.Now()) || direct && !ps.Strangers.Take("", a.Now()) {
		return unsigned(copy.Say("peer.busy", "me", me), "busy")
	}
	cert := ""
	if direct {
		cert = peer.StatedCert(b["tls"])
		if cert == "" || peer.BoundKey(b["tls"], name, cert) != key {
			return unsigned(copy.Say("pair.tls-unbound", "peer", name), "bad-request")
		}
	}
	if len(ps.pending) >= PendingMax {
		shown := func(p string) int {
			if q := ps.machine(p); q != nil && q.State == "requested" {
				return 1
			}
			return 0
		}
		var ids []string
		for id, q := range ps.pending {
			if q.theirCommit != "" {
				ids = append(ids, id)
			}
		}
		if len(ids) == 0 {
			return unsigned(copy.Say("pair.busy", "me", me), "pairing-busy")
		}
		sort.SliceStable(ids, func(i, j int) bool {
			if d := shown(ids[i]) - shown(ids[j]); d != 0 {
				return d < 0
			}
			return ps.pending[ids[i]].at < ps.pending[ids[j]].at
		})
		ps.drop(ids[0])
	}
	myNonce := randomHex(16)
	e, err, ok := ps.Cap.Run(func() (Envelope, error) {
		return a.signWith(Out{Kind: "reply", To: m.From, Re: m.ID, Key: a.d.Key.Key(), Body: js.Obj{{K: "nonce", V: myNonce}, {K: "person", V: mine}}})
	}, false)
	if !ok || err != nil {
		return unsigned(copy.Say("peer.busy", "me", me), "busy")
	}
	ps.pending[m.From] = &pending{theirKey: key, theirPerson: theirPerson, address: from, theirCommit: cm, myNonce: myNonce, at: a.Now(), name: name, cert: cert}
	a.l.After(a.d.Clock, engine.CODE_MS, func() {
		if q := ps.pending[m.From]; q != nil && q.myNonce == myNonce {
			delete(ps.pending, m.From)
		}
	})
	return e
}

// --- Pairing, from this side ---

// Paired is pairing's answer: the other machine, its name, the code both show, and what pairing lets it do here.
type Paired struct {
	OK     bool   `json:"ok"`
	Peer   string `json:"peer,omitempty"`
	Name   string `json:"name,omitempty"`
	Code   string `json:"code,omitempty"`
	Grants string `json:"grants,omitempty"`
	Why    string `json:"why,omitempty"`
}

func deref(p *int64) int64 {
	if p == nil {
		return 0
	}
	return *p
}

func refusedPair(why string) Paired { return Paired{Why: why} }

// Pair asks the machine at address to pair: commit, its nonce, reveal. Both then show the same six digits.
func (ps *Peers) Pair(address string) Paired {
	a := ps.a
	var cert string
	hasCert := false
	at := address
	ps.OpenToPairing()
	raw, err := a.d.Transport.Hello(address, ReadTimeoutMs, func(c, ip string) { cert, hasCert, at = c, c != "" || hasCert, ip })
	if err != nil {
		return refusedPair(UnreachedWhy(address, err, a.d.Transport.TLS(HostOf(address))))
	}
	hi := bodyOf(raw)
	peerID, _ := hi.Str("id")
	name := address
	if n, ok := hi.Str("name"); ok && n != "" {
		name = cli.Plain(js.Slice(n, 64))
	}
	if string(hi["taskbox"]) != "1" {
		return refusedPair(copy.Say("pair.not-taskbox", "address", address))
	}
	if !engine.IsMachineID(peerID) {
		return refusedPair(copy.Say("pair.old-peer", "peer", name))
	}
	if peerID == ps.me() {
		return refusedPair(copy.Say("pair.this-mac"))
	}
	bound := ""
	if hasCert {
		bound = peer.BoundKey(hi["tls"], name, cert)
		if _, has := hi["tls"]; !has {
			return refusedPair(copy.Say("pair.not-open", "me", name))
		}
		if bound == "" {
			return refusedPair(copy.Say("pair.tls-unbound", "peer", name))
		}
		if ps.TLS == nil {
			return refusedPair(copy.Say("pair.no-tls", "me", ps.myName()))
		}
	}
	if p := ps.machine(peerID); p != nil && p.State == "requested" {
		return refusedPair(copy.Say("pair.busy", "me", ps.myName()))
	}
	myPerson := a.MyPerson()
	if myPerson == "" {
		return refusedPair(copy.Say("pair.no-my-key", "me", ps.myName()))
	}
	mine := randomHex(16)
	body := js.Obj{{K: "commit", V: peer.Commit(Ident(a.d.Key.Key(), myPerson), mine)}, {K: "person", V: myPerson}, {K: "name", V: ps.myName()}}
	if hasCert {
		body = append(body, js.KV{K: "tls", V: ps.TLS})
	}
	ask, err := a.signWith(Out{Kind: "pair-ask", To: peerID, Key: a.d.Key.Key(), Body: body})
	if err != nil {
		return refusedPair(err.Error())
	}
	askID := idOf(ask)
	back, err := a.d.Transport.Post(at, ask, ReadTimeoutMs, cert)
	if err != nil {
		return refusedPair(UnreachedWhy(name, err, hasCert))
	}
	if why, _, ok := unsignedOf(back); ok {
		return refusedPair(why)
	}
	o := peer.Open(back, ps.me(), a.Now(), func(m peer.Message) string {
		if e, ok := peer.EnvelopeOf(back); ok && m.Key != "" && m.Key == peer.SignedBy(e) {
			return m.Key
		}
		return ""
	}, nil)
	if !o.OK {
		return refusedPair(o.Why)
	}
	if o.M.Re != askID || o.M.From != peerID {
		return refusedPair(copy.Say("peer.wrong-answer", "peer", name))
	}
	ob := bodyOf(o.M.Body)
	if why, _, ok := refusal(ob); ok {
		return refusedPair(why)
	}
	if bound != "" && o.Key != bound {
		return refusedPair(copy.Say("pair.tls-unbound", "peer", name))
	}
	theirs, ok := ob.Str("nonce")
	if !ok || !nonceRe.MatchString(theirs) {
		return refusedPair(copy.Say("pair.no-reply", "peer", name))
	}
	var tpAny any
	json.Unmarshal(ob["person"], &tpAny)
	if peer.SkKeyProblem(tpAny) != "" {
		return refusedPair(copy.Say("pair.old-peer", "peer", name))
	}
	tp := tpAny.(string)
	reveal, err := a.signWith(Out{Kind: "pair-reveal", To: peerID, Body: js.Obj{{K: "nonce", V: mine}}})
	if err != nil {
		return refusedPair(err.Error())
	}
	rb, err := a.d.Transport.Post(at, reveal, ReadTimeoutMs, cert)
	if err != nil {
		return refusedPair(UnreachedWhy(name, err, hasCert))
	}
	if why, _, ok := unsignedOf(rb); ok {
		return refusedPair(why)
	}
	r := peer.Open(rb, ps.me(), a.Now(), func(peer.Message) string { return o.Key }, nil)
	if !r.OK {
		return refusedPair(r.Why)
	}
	if why, _, ok := refusal(bodyOf(r.M.Body)); ok {
		return refusedPair(why)
	}
	c := peer.Code(peer.Side{Key: Ident(a.d.Key.Key(), myPerson), Nonce: mine}, peer.Side{Key: Ident(o.Key, tp), Nonce: theirs})
	started := a.Local(engine.Event{Type: "pair", Peer: peerID, Name: name, Code: c, Key: o.Key, Person: tp}, nil, nil, nil)
	if !started.OK {
		return refusedPair(started.Why)
	}
	ps.pending[peerID] = &pending{theirKey: o.Key, theirPerson: tp, address: at, at: a.Now(), name: name, cert: cert}
	key := o.Key
	a.l.After(a.d.Clock, engine.CODE_MS, func() {
		if q := ps.pending[peerID]; q != nil && q.theirKey == key {
			delete(ps.pending, peerID)
		}
	})
	o2 := a.Model.Settings.Offers
	return Paired{OK: true, Peer: peerID, Name: name, Code: c, Grants: engine.PairingGrant(o2.Vm, o2.Host, name)}
}

// Confirm: the person compared the codes and said yes; only then is the key the code was computed over pinned.
func (ps *Peers) Confirm(p, code string, proof json.RawMessage) Answer {
	a := ps.a
	q := ps.pending[p]
	name := ps.nameOf(p)
	m := ps.machine(p)
	if q == nil {
		if m == nil || m.State != "requested" {
			return Answer{Why: copy.Say("pair.not-pairing", "me", ps.myName(), "peer", name)}
		}
		a.Local(engine.Event{Type: "cancel-pairing", Peer: p}, nil, nil, nil)
		return Answer{Why: copy.Say("pair.expired", "peer", name)}
	}
	if m == nil || m.AskedKey != q.theirKey {
		return Answer{Why: copy.Say("pair.changed", "me", ps.myName(), "peer", name)}
	}
	r := a.Local(engine.Event{Type: "confirm-code", Peer: p, Code: code}, proof, nil, nil)
	m = ps.machine(p)
	if r.OK || m == nil || m.State != "requested" {
		delete(ps.pending, p)
	}
	if r.OK && (m == nil || m.State != "ready") {
		return Answer{Why: copy.Say("pair.restarted-code", "peer", name)}
	}
	if r.OK {
		a.Shell.Addresses[p] = q.address
		if a.Shell.Certs == nil {
			a.Shell.Certs = map[string]string{}
		}
		if q.cert != "" {
			a.Shell.Certs[p] = q.cert
		} else {
			delete(a.Shell.Certs, p)
		}
		a.Persist(a.Model)
		if ps.OnWindow != nil {
			ps.OnWindow()
		}
		a.l.Go(func() { ps.ReadPeer(p) })
	}
	return r
}

// PairingRow is a pairing waiting for a person's yes here.
type PairingRow struct {
	Peer   string `json:"peer"`
	Name   string `json:"name"`
	Code   string `json:"code"`
	Since  int64  `json:"since"`
	Grants string `json:"grants"`
	Asked  bool   `json:"asked"`
	From   string `json:"from,omitempty"`
}

// Pairing is each pairing waiting for a person's yes here.
func (ps *Peers) Pairing() []PairingRow {
	out := []PairingRow{}
	o := ps.a.Model.Settings.Offers
	for p := range ps.a.Model.Machines.Values() {
		if p.State != "requested" || p.Code == "" {
			continue
		}
		r := PairingRow{Peer: p.ID, Name: p.Name, Code: p.Code, Since: deref(p.CodeSince), Grants: engine.PairingGrant(o.Vm, o.Host, p.Name), Asked: p.Asked}
		if q := ps.pending[p.ID]; q != nil && p.Asked {
			r.From = copy.Say("pair.direct-from", "address", HostOf(q.address))
		}
		out = append(out, r)
	}
	return out
}

// refusal is a signed reply's refusal, if it is one: its words, and its code when the Mac sent one this Mac knows.
func refusal(b Body) (why, code string, ok bool) {
	why, ok = b.Str("refused")
	if !ok {
		return "", "", false
	}
	code, _ = b.Str("code")
	if !engine.IsCode(code) {
		code = ""
	}
	return why, code, true
}

// Ident is what pairing's commit and code are computed over: the device key and the person key.
func Ident(key, person string) string {
	if person != "" {
		return key + "\n" + person
	}
	return key
}

var portRe = regexp.MustCompile(`^[^:\]]*:(\d{1,5})$|^\[.*\]:(\d{1,5})$`)

// PortOf is an address's port: "100.64.0.2:47821" or "[fd7a::1]:47821"; the peer port when it names none.
func PortOf(address string) int {
	if m := portRe.FindStringSubmatch(address); m != nil {
		for _, g := range m[1:] {
			if g != "" {
				n, _ := strconv.Atoi(g)
				return n
			}
		}
	}
	return peer.PeerPort
}

var (
	hostBracket = regexp.MustCompile(`^\[(.*)\](:\d+)?$`)
	hostPort    = regexp.MustCompile(`^([^:]+):\d+$`)
)

// HostOf is an address's host part.
func HostOf(address string) string {
	return hostPort.ReplaceAllString(hostBracket.ReplaceAllString(address, "$1"), "$1")
}

// BodyOf reads a JSON object as raw fields (empty for anything else).
func BodyOf(raw json.RawMessage) Body { return bodyOf(raw) }

// OrderedObject reads a JSON object keeping its keys in order, each value raw.
func OrderedObject(b []byte) (js.Obj, bool) { return orderedObject(b) }

// Obj is the OpResult as the socket and the bridge write it.
func (r OpResult) Obj() js.Obj {
	if r.OK {
		return js.Obj{{K: "ok", V: true}, {K: "body", V: r.Body}}
	}
	o := optS(js.Obj{{K: "ok", V: false}, {K: "why", V: r.Why}}, "code", r.Code)
	if r.Unreached {
		o = append(o, js.KV{K: "unreached", V: true})
	}
	return o
}
