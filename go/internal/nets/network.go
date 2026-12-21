// Package nets is the network between machines, as one seam (network.ts): how this machine is reached and reaches
// others, whether the wire is encrypted, who is nearby, who is online, and what setup needs. Trust is never the
// network's: every message is signed by the sender's device key and checked against the pinned one (the peer
// package), whatever carries it. Two providers: Tailscale (tailnet.go) when it is installed, and direct (direct.go),
// always there: TLS with pinned keys to an address typed or learned at pairing. peer's net.go carries the bytes
// over whichever network an address is on.
package nets

import (
	"time"

	"github.com/seams-is/taskbox/go/internal/js"
)

// Node is a machine the network lists, by the provider's own stable id: its name (unique on that network), its OS as
// the network reports it, and when it was last seen. Address is its IPv4 address on the network, what is dialled;
// "" is none (JSON null). LastSeen is in ms, 0 for never. Owner is the account it is signed in as, where the
// network says.
type Node struct {
	ID       string
	Online   bool
	Address  string
	Name     string
	OS       string
	LastSeen int64
	Owner    string
}

// MarshalJSON writes the keys as the TypeScript object has them.
func (n Node) MarshalJSON() ([]byte, error) {
	var addr any
	if n.Address != "" {
		addr = n.Address
	}
	o := js.Obj{{K: "id", V: n.ID}, {K: "online", V: n.Online}, {K: "address", V: addr}, {K: "name", V: n.Name}, {K: "os", V: n.OS}}
	if n.LastSeen != 0 {
		o = append(o, js.KV{K: "lastSeen", V: n.LastSeen})
	}
	if n.Owner != "" {
		o = append(o, js.KV{K: "owner", V: n.Owner})
	}
	return o.MarshalJSON()
}

// NetworkState is one read of a network that worked. Running: the provider is on. NotLinked is "linked: false": up
// but with no working network under it (Wi-Fi down, a network that wants a browser sign-in), left out when it is.
// State is the provider's own word for its state, to show. Local: only the machines found nearby (the direct
// path's Bonjour), not a whole network's list. Self is this machine's own address on the network, SelfID its id.
type NetworkState struct {
	Running   bool
	NotLinked bool
	State     string
	Machines  []Node
	Local     bool
	Self      string
	SelfID    string
}

// MarshalJSON writes the keys in the order the providers write them (Tailscale's never has local, the direct
// path's never has selfId); machines is [] never null.
func (s NetworkState) MarshalJSON() ([]byte, error) {
	o := js.Obj{{K: "running", V: s.Running}}
	if s.NotLinked {
		o = append(o, js.KV{K: "linked", V: false})
	}
	machines := s.Machines
	if machines == nil {
		machines = []Node{}
	}
	o = append(o, js.KV{K: "state", V: s.State}, js.KV{K: "machines", V: machines})
	if s.Local {
		o = append(o, js.KV{K: "local", V: true})
	}
	if s.Self != "" {
		o = append(o, js.KV{K: "self", V: s.Self})
	}
	if s.SelfID != "" {
		o = append(o, js.KV{K: "selfId", V: s.SelfID})
	}
	return o.MarshalJSON()
}

// Why a read failed. Absent: its provider isn't installed on this machine, which is a state to show, not a failure;
// the rest are reads that failed.
const (
	WhyAbsent     = "absent"
	WhyUnreadable = "unreadable"
	WhyTimeout    = "timeout"
	WhyNotJSON    = "not-json"
)

// NetworkRead is one read of the network: State when OK, else Why and Detail.
type NetworkRead struct {
	OK     bool
	State  NetworkState
	Why    string
	Detail string
}

// MarshalJSON writes {ok, state} or {ok, why, detail}.
func (r NetworkRead) MarshalJSON() ([]byte, error) {
	if r.OK {
		return js.Obj{{K: "ok", V: true}, {K: "state", V: r.State}}.MarshalJSON()
	}
	return js.Obj{{K: "ok", V: false}, {K: "why", V: r.Why}, {K: "detail", V: r.Detail}}.MarshalJSON()
}

// Look is each turn's word on liveness, on the provider's own cadence: whether this machine is on the network (a
// blip isn't down), whether it has a working network under it (NotLinked is "linked: false"), and each address the
// network lists, online or not. Names holds each name held by one machine, lower-cased, to its address; nil when
// unread (a non-nil empty map is a read that found none, as {} is in the TypeScript). Go writes a map's keys sorted
// where JavaScript writes them as put in: a Look that is written out needs its own writer.
type Look struct {
	Up        bool
	NotLinked bool
	Online    map[string]bool
	Names     map[string]string
}

// Health is up (on the network), absent (its provider isn't installed here: not an error, setup says what it
// means) or not-up (installed but not on the network).
type Health string

const (
	HealthUp     Health = "up"
	HealthAbsent Health = "absent"
	HealthNotUp  Health = "not-up"
)

// Reach is what the shell needs of the network: where to listen and whom to answer. Allows is the only addresses
// dialled (peer's net.go) and answered, and Listen is where this machine listens: its addresses on the network now,
// none while it isn't on it. No two providers allow the same address.
type Reach interface {
	Allows(ip string) bool
	Listen() []string
}

// Answerer is a network whose listener answers fewer addresses than it allows (the direct path: its own subnets
// only).
type Answerer interface{ Answers(ip string) bool }

// Carrier is a plain-HTTP network: whether it carries traffic to that address now (Tailscale: up, and listing it).
type Carrier interface{ Carries(ip string) bool }

// Network is one provider. Envelopes are signed, not encrypted (the peer package), so every provider encrypts each
// hop. TLS says taskbox encrypts it, with TLS and each side's pinned certificate; else the network does (Tailscale's
// WireGuard) and the bytes go as plain HTTP inside it. Look is read each turn, and Reads counts the reads it made,
// so the listener follows each new one. Nearby is the machines on the network, read now (Add a machine): a network
// that can't find machines lists none, and the person types an address. Health and Setup read now, and Setup opens
// what the person needs next, saying what to do there. VMBlock is the ranges a box (a job's VM) must never reach.
// Look, Nearby, Health and Setup may run a program or wait on one.
type Network interface {
	Reach
	Provider() string
	Encrypts() bool
	TLS() bool
	Look() Look
	Reads() int
	Nearby() NetworkRead
	Health() Health
	Setup() string
	VMBlock() []string
}

// VMBlock is every provider's ranges, blocked in every VM whichever network is in use: one installed later is still
// kept out.
func VMBlock() []string { return append(append([]string{}, TailscaleVMBlock...), DirectVMBlock...) }

// NetworkOf is the network an address is on: the one that allows it. Providers never overlap (Tailscale's
// 100.64/10 is never direct), so there is at most one. ok is false when none does.
func NetworkOf[N interface{ Allows(string) bool }](nets []N, ip string) (n N, ok bool) {
	for _, x := range nets {
		if x.Allows(ip) {
			return x, true
		}
	}
	return n, false
}

// realNow is the wall clock in ms, for a network made with no clock of its own.
func realNow() int64 { return time.Now().UnixMilli() }
