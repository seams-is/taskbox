package engine

// The observed dimension: reach, one Mac's view of a paired Mac, computed from when it last answered.

type Transition struct {
	ID      string `json:"id"`
	From    string `json:"from"`
	To      string `json:"to"`
	Trigger string `json:"trigger"`
}

var REACH_TRANSITIONS = []Transition{
	{"R1", "fresh", "stale", "no answer for 40 s, or this Mac cut off"},
	{"R2", "stale", "fresh", "answer, or a signed message from it"},
	{"R3", "stale", "offline", "3 min of this Mac awake and on its network, the network says peer offline or can't say (direct)"},
	{"R4", "stale", "not-answering", "3 min of this Mac awake and on its network, Tailscale says peer online"},
	{"R5", "offline", "fresh", "answer"},
	{"R6", "not-answering", "fresh", "answer"},
	{"R7", "offline", "not-answering", "Tailscale sees it come online"},
	{"R8", "not-answering", "offline", "Tailscale sees it go offline"},
	{"R9", "fresh", "version-mismatch", "answers with an incompatible protocol"},
	{"R10", "version-mismatch", "fresh", "versions agree after an update"},
	{"R11", "version-mismatch", "stale", "no answer for 40 s"},
}

// AwakeSince is how long this Mac was awake and on the tailnet since t.
func AwakeSince(f *Facts, t, now int64) int64 {
	var off int64
	for _, s := range f.Slept {
		if s.At > t {
			off += s.Ms
		}
	}
	for _, s := range f.CutOff {
		if s.At > t {
			off += s.Ms
		}
	}
	return now - t - off
}

// lastSign is when a paired Mac was last known to be there: its last answer, or its last signed message.
func lastSign(p *Machine) int64 {
	at := p.WatchingSince
	var heard int64
	if p.Read != nil {
		at = p.Read.At
		if p.Read.Heard != nil {
			heard = *p.Read.Heard
		}
	}
	return max(at, heard)
}

// cutOff is whether this Mac is cut off from the tailnet, and why ("" if not).
func cutOff(m *Model, now int64) string {
	any := false
	for p := range m.Machines.Values() {
		if p.State == "ready" {
			any = true
		}
	}
	if !any {
		return ""
	}
	if !m.Facts.Network.SelfOnline {
		return "signed-out"
	}
	if l := m.Facts.Network.Linked; l == nil || *l {
		return ""
	}
	for p := range m.Machines.Values() {
		if p.State == "ready" && now-lastSign(p) < STALE_MS {
			return ""
		}
	}
	return "no-network"
}

// Reach is how this Mac sees a paired Mac ("" for one that isn't ready).
func Reach(p *Machine, f *Facts, now int64) string {
	if p.State != "ready" {
		return ""
	}
	if !f.Network.SelfOnline || f.Cut != nil {
		return "stale"
	}
	since := lastSign(p)
	if now-since < STALE_MS && p.Read != nil {
		if Compatible(p.Read.Protocol, PROTOCOL) {
			return "fresh"
		}
		return "version-mismatch"
	}
	if AwakeSince(f, since, now) < LOST_MS {
		return "stale"
	}
	if f.Network.Peers[p.ID] {
		return "not-answering"
	}
	return "offline"
}
