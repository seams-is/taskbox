package agent

import (
	"encoding/json"
	"math"
	"slices"
	"strings"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/peer"
)

// A person's proof (person.ts): Touch ID or the login password at a Mac, as a signature by that Mac's person key
// over what the person said yes to. Taskbox.app makes it; the box that acts checks it here.

const PersonNS = "taskbox-person"

// PersonActions are the actions a proof names; Always, those that need one every time.
var (
	PersonActions = []string{"confirm-code", "set-up-again", "remove", "set-whole-mac", "set-offers", "set-export"}
	always        = []string{"confirm-code", "set-up-again", "remove", "set-whole-mac"}
)

// Both is setup's one yes to its two choices: its id is OffersID, "|", then the account's name.
const Both = "set-offers-whole-mac"

var offerKeys = []string{"vm", "host", "github", "noSecrets", "private", "diagnostics"}

func offerOn(o engine.Offers, k string) bool {
	switch k {
	case "vm":
		return o.Vm
	case "host":
		return o.Host
	case "github":
		return o.Github
	case "noSecrets":
		return o.NoSecrets
	case "private":
		return o.Private
	case "diagnostics":
		return o.Diagnostics
	}
	return false
}

// OffersID is what a set-offers proof says yes to: what is on, and the caps when it sets them.
func OffersID(o engine.Offers, caps *engine.CapsIn) string {
	var on []string
	for _, k := range offerKeys {
		if offerOn(o, k) {
			on = append(on, k)
		}
	}
	id := strings.Join(on, "+")
	if id == "" {
		id = "none"
	}
	if caps != nil {
		n := func(p *float64) string {
			if p == nil {
				return "undefined"
			}
			return copy.Num(*p)
		}
		id += ";" + n(caps.Macos) + "," + n(caps.Linux) + "," + n(caps.Host)
	}
	return id
}

// Proof is a person's yes as Taskbox.app sends it.
type Proof struct {
	Machine string  `json:"machine"` // the machine the person was at, whose person key signed, by id
	On      string  `json:"on"`      // the box it acts on, by id
	Action  string  `json:"action"`
	ID      string  `json:"id"`
	At      float64 `json:"at"`
	Sig     string  `json:"sig"`
}

// ProofText is the bytes signed: one field a line.
func ProofText(p Proof) string {
	// not copy: what a person's key signs
	return "taskbox-person v1\n" + p.Machine + "\n" + p.On + "\n" + p.Action + "\n" + p.ID + "\n" + copy.Num(p.At) + "\n"
}

// NeedsPerson is whether the command always needs a person's proof.
func NeedsPerson(e *engine.Event) bool { return slices.Contains(always, e.Type) }

// ProofID is what a command's proof must name as its id ("" and false: the command takes none).
func ProofID(c *engine.Event, box string) (string, bool) {
	switch c.Type {
	case "confirm-code":
		return c.Peer, true
	case "set-up-again":
		return box, true
	case "remove":
		if c.Everything {
			return box + ";everything", true
		}
		return box, true
	case "set-whole-mac":
		if c.Account == nil {
			return "none", true
		}
		return c.Account.Name, true
	case "set-offers":
		if c.Offers == nil {
			return OffersID(engine.Offers{}, c.Caps), true
		}
		return OffersID(*c.Offers, c.Caps), true
	case "set-export":
		if c.Endpoint == nil {
			return "off", true
		}
		return *c.Endpoint, true
	}
	return "", false
}

var verbs = map[string]string{"confirm-code": "person.verb-confirm-code", "set-up-again": "person.verb-set-up-again", "remove": "person.verb-remove", "set-whole-mac": "person.verb-set-whole-mac", "set-offers": "person.verb-set-offers", "set-export": "person.verb-set-export"}

// ProofCheck is who and what a proof is checked against: the box and the machine (ids), the machine's person key
// ("" none), the time, and the two names for the words.
type ProofCheck struct {
	Box, Mac, Key    string
	Now              int64
	BoxName, MacName string
}

// ProofProblem says why proof (any JSON, nil for none) doesn't show a person at Mac said yes to c on Box; "" when it does.
func ProofProblem(c *engine.Event, proof json.RawMessage, o ProofCheck) string {
	verb := copy.Say(verbs[c.Type])
	how := copy.Say("person.how", "mac", o.MacName)
	if o.Key == "" {
		if o.Mac == o.Box {
			return copy.Say("person.no-key-here", "verb", verb, "how", how, "mac", o.MacName)
		}
		return copy.Say("person.no-key-there", "verb", verb, "how", how, "me", o.BoxName, "mac", o.MacName)
	}
	p, ok := proofOf(proof)
	if !ok {
		return copy.Say("person.needed", "verb", verb, "how", how)
	}
	if p.Machine != o.Mac || p.On != o.Box || !proofNames(p, c, o.Box) {
		return copy.Say("person.other-approval", "type", c.Type)
	}
	if math.Abs(float64(o.Now)-p.At) > engine.SKEW_MS {
		return copy.Say("check.clock")
	}
	if peer.SignsInProcess(o.Key, []byte(ProofText(p)), p.Sig, PersonNS, true) {
		return ""
	}
	return copy.Say("person.bad-signature", "mac", o.MacName, "type", c.Type)
}

// proofOf reads a proof whose sig is a string and at a number; its other fields are taken as strings where they are
// strings, and as nothing otherwise, so a proof of the wrong shape names no one.
func proofOf(raw json.RawMessage) (Proof, bool) {
	var f map[string]json.RawMessage
	if len(raw) == 0 || json.Unmarshal(raw, &f) != nil || f == nil {
		return Proof{}, false
	}
	var p Proof
	if !isString(f["sig"]) || json.Unmarshal(f["sig"], &p.Sig) != nil || len(f["at"]) == 0 || json.Unmarshal(f["at"], &p.At) != nil {
		return Proof{}, false
	}
	for k, into := range map[string]*string{"machine": &p.Machine, "on": &p.On, "action": &p.Action, "id": &p.ID} {
		if isString(f[k]) {
			json.Unmarshal(f[k], into)
		} else {
			*into = "\x00" // matches no id or action
		}
	}
	return p, true
}

// proofNames is whether the proof says yes to this command: its own action and id, or setup's yes to both naming
// its part.
func proofNames(p Proof, c *engine.Event, box string) bool {
	if p.Action == c.Type {
		id, ok := ProofID(c, box)
		return ok && p.ID == id
	}
	if p.Action != Both || (c.Type != "set-offers" && c.Type != "set-whole-mac") {
		return false
	}
	cut := strings.LastIndex(p.ID, "|")
	if cut < 0 {
		return false
	}
	if c.Type == "set-offers" {
		id, _ := ProofID(c, box)
		return p.ID[:cut] == id
	}
	return c.Account != nil && p.ID[cut+1:] == c.Account.Name
}

func isString(r json.RawMessage) bool { return len(r) > 0 && r[0] == '"' }
