package peer

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"slices"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// What machines send each other (wire.ts): one JSON message, signed by the sender's device key, as the body of an
// HTTP POST (net.go). A message names its sender and receiver by machine id, carries its time and a fresh id, and
// works once: a copy replayed, sent to another machine, or older than 5 min is refused. Its sender is the hash of
// the key that signed it, so no one can speak as another machine.

// PeerPort is the port taskbox answers other Macs on.
const PeerPort = 47_821

// BodyMax is the most a message's body may be: a peer can't make this Mac hold more than this for one.
const BodyMax = 256 * 1024

// Kinds is every kind of message, as wire.ts KINDS lists them. A Mac older than one refuses it as unknown.
var Kinds = []string{"status", "command", "announce", "tell", "pair-ask", "pair-reveal", "reply", "read-log", "upload", "outputs", "about", "vm-list", "vm-stop", "update", "restart", "outputs-got", "items"}

// Message is a message as it was read. Body is the body's JSON, always an object.
type Message struct {
	Kind string
	From string
	To   string
	At   float64
	ID   string
	Re   string // a reply's request id
	Key  string // pair-ask and its reply only: the sender's device key, checked against the signature
	Body json.RawMessage
}

// Envelope is a message's JSON text exactly as signed, and its armoured SSH signature.
type Envelope struct {
	M string `json:"m"`
	S string `json:"s"`
}

// NewID is a fresh message id: 16 random bytes in hex.
func NewID() string {
	b := make([]byte, 16)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// Out is a message to seal. ID "" gets a fresh one; Body nil is {}.
type Out struct {
	Kind, From, To string
	At             int64
	ID, Re, Key    string
	Body           any
}

// Seal signs a message with k.
func Seal(k DeviceKey, m Out) (Envelope, error) {
	id := m.ID
	if id == "" {
		id = NewID()
	}
	body := m.Body
	if body == nil {
		body = js.Obj{}
	}
	o := js.Obj{{K: "v", V: 1}, {K: "kind", V: m.Kind}, {K: "from", V: m.From}, {K: "to", V: m.To}, {K: "at", V: m.At}}
	if m.Re != "" {
		o = append(o, js.KV{K: "re", V: m.Re})
	}
	if m.Key != "" {
		o = append(o, js.KV{K: "key", V: m.Key})
	}
	o = append(o, js.KV{K: "body", V: body}, js.KV{K: "id", V: id})
	text := string(js.Marshal(o))
	s, err := k.Sign(text, PeerNS)
	if err != nil {
		return Envelope{}, err
	}
	return Envelope{M: text, S: s}, nil
}

// Opened is an envelope read: its message and the key that signed it, or why not, with its code.
type Opened struct {
	OK   bool
	M    Message
	Key  string
	Why  string
	Code string
}

func refused(code, why string) Opened { return Opened{Why: why, Code: code} }

var idRe = regexp.MustCompile(`^[0-9a-f]{32}$`)

// EnvelopeOf reads raw JSON as an envelope: an object whose m and s are strings; ok is false for anything else.
func EnvelopeOf(raw []byte) (Envelope, bool) {
	var f map[string]json.RawMessage
	if json.Unmarshal(raw, &f) != nil || f == nil {
		return Envelope{}, false
	}
	var e Envelope
	if json.Unmarshal(f["m"], &e.M) != nil || json.Unmarshal(f["s"], &e.S) != nil || !isString(f["m"]) || !isString(f["s"]) {
		return Envelope{}, false
	}
	return e, true
}

func isString(r json.RawMessage) bool { return len(r) > 0 && r[0] == '"' }

// decode reads a message's text, or ok false for anything that isn't one whole message: refused where it is read.
func decode(text string) (m Message, wellFormed, forHere bool) {
	if !json.Valid([]byte(text)) {
		return m, false, false
	}
	var f map[string]json.RawMessage
	if json.Unmarshal([]byte(text), &f) != nil || f == nil {
		return m, true, false // JSON, but not an object: no message for here
	}
	str := func(k string, into *string, needed bool) bool {
		r, ok := f[k]
		if !ok {
			return !needed
		}
		return isString(r) && json.Unmarshal(r, into) == nil
	}
	var v float64
	vr := f["v"]
	if len(vr) == 0 || json.Unmarshal(vr, &v) != nil || v != 1 {
		return m, true, false
	}
	ar := f["at"]
	if len(ar) == 0 || ar[0] == '"' || json.Unmarshal(ar, &m.At) != nil || math.IsInf(m.At, 0) {
		return m, true, false
	}
	if !str("kind", &m.Kind, true) || !str("from", &m.From, true) || !str("to", &m.To, true) || !str("id", &m.ID, true) || !str("re", &m.Re, false) || !str("key", &m.Key, false) {
		return m, true, false
	}
	m.Body = f["body"]
	if len(m.Body) == 0 || m.Body[0] != '{' {
		return m, true, false
	}
	return m, true, true
}

// Open reads an envelope sent to me: well formed, in time, and signed by the key keyOf names for its sender (the
// pinned key), or for a pair-ask by the key it carries; and that key's id is its sender. nameOf: for the words.
func Open(raw []byte, me string, now int64, keyOf func(Message) string, nameOf func(string) string) Opened {
	if nameOf == nil {
		nameOf = func(id string) string { return id }
	}
	e, ok := EnvelopeOf(raw)
	if !ok {
		return refused("not-taskbox", copy.Say("wire.not-taskbox"))
	}
	return OpenEnvelope(e, me, now, keyOf, nameOf)
}

// OpenEnvelope is Open for an envelope already read.
func OpenEnvelope(e Envelope, me string, now int64, keyOf func(Message) string, nameOf func(string) string) Opened {
	if nameOf == nil {
		nameOf = func(id string) string { return id }
	}
	if js.Len(e.M) > BodyMax || js.Len(e.S) > 4000 {
		return refused("too-big", copy.Say("wire.too-big"))
	}
	m, wellFormed, forHere := decode(e.M)
	if !wellFormed {
		return refused("not-taskbox", copy.Say("wire.not-taskbox"))
	}
	if !forHere || !slices.Contains(Kinds, m.Kind) || !engine.IsMachineID(m.From) || m.To != me || !idRe.MatchString(m.ID) {
		return refused("not-for-here", copy.Say("wire.not-for-here"))
	}
	if math.Abs(float64(now)-m.At) > float64(engine.SKEW_MS) {
		return refused("clock", copy.Say("check.clock"))
	}
	key := keyOf(m)
	if key == "" {
		return refused("not-paired", copy.Say("peer.not-paired", "me", nameOf(me)))
	}
	if engine.MachineID(key) != m.From || !Verify(key, e.M, e.S) {
		return refused("untrusted-key", copy.Say("wire.bad-signature", "peer", nameOf(m.From)))
	}
	return Opened{OK: true, M: m, Key: key}
}

// SignedBy is the key in an envelope's signature, before it is trusted: what a pair-ask and its answer carry.
func SignedBy(e Envelope) string {
	if b := SignatureKey(e.S); b != "" {
		return SK + " " + b
	}
	return ""
}

// SeenMax bounds the ids kept: when full, a message is refused rather than taken unrecorded.
const SeenMax = 50_000

// Seen is the ids seen in the last 2 × SKEW_MS, so a message works once. Kept in memory: after a restart the
// clock check still bounds a replay to the same 5 min, and every changing request the engine takes is idempotent
// by id or guarded by its state. Only ids signed by keys this Mac knows are kept, the oldest dropped as they age.
// Not safe for use by more than one goroutine at once: its owner holds it.
type Seen struct {
	max   int
	order []string
	at    map[string]int64
}

// NewSeen keeps at most max ids (SeenMax when max is 0).
func NewSeen(max int) *Seen {
	if max == 0 {
		max = SeenMax
	}
	return &Seen{max: max, at: map[string]int64{}}
}

// Fresh says whether id is new ("fresh", and now recorded), already seen ("used"), or can't be recorded ("full").
func (s *Seen) Fresh(id string, now int64) string {
	n := 0
	for n < len(s.order) && now-s.at[s.order[n]] > 2*engine.SKEW_MS {
		delete(s.at, s.order[n])
		n++
	}
	s.order = s.order[n:]
	if _, ok := s.at[id]; ok {
		return "used"
	}
	if len(s.order) >= s.max {
		return "full"
	}
	s.at[id] = now
	s.order = append(s.order, id)
	return "fresh"
}

// Size is how many ids are kept.
func (s *Seen) Size() int { return len(s.order) }

// Commit is the asker's commitment to its pairing nonce, made before it sees the other's.
func Commit(key, nonce string) string {
	h := sha256.Sum256([]byte("taskbox-pair-commit\n" + key + "\n" + nonce))
	return hex.EncodeToString(h[:])
}

// Side is one Mac's half of a pairing: its key and nonce.
type Side struct{ Key, Nonce string }

// Code is pairing's six digits, the same from either side. A Mac in the middle can't choose keys or nonces until
// both screens agree: it has one chance in a million.
func Code(a, b Side) string {
	if a.Key > b.Key {
		a, b = b, a
	}
	h := sha256.Sum256(bytes.Join([][]byte{[]byte("taskbox-pair-code"), []byte(a.Key), []byte(a.Nonce), []byte(b.Key), []byte(b.Nonce)}, []byte("\n")))
	return fmt.Sprintf("%06d", binary.BigEndian.Uint32(h[:4])%1_000_000)
}
