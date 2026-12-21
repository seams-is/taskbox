package nets

import (
	"regexp"
)

// PairedAt is a paired machine, as the liveness check needs it (host.ts PairedAt): a machine kept with a
// certificate (paired over the direct path) is on that network whatever its address is, and one kept without is on
// the network its address is in, and one kept by name without a certificate (a MagicDNS name) on Tailscale.
// Tailscale is down for the check only while a paired machine is on it, so a machine paired only directly never
// asks for Tailscale.
type PairedAt struct {
	Address string
	Direct  bool
}

// "100.64.0.2:47821" to its host part (agent's HostOf).
var (
	hostBracket = regexp.MustCompile(`^\[(.*)\](:\d+)?$`)
	hostPort    = regexp.MustCompile(`^([^:]+):\d+$`)
)

func hostOf(address string) string {
	return hostPort.ReplaceAllString(hostBracket.ReplaceAllString(address, "$1"), "$1")
}

// MergedLook is the networks' looks merged: one Look, and whether Tailscale is down for a machine paired on it.
type MergedLook struct {
	Look
	TailscaleDown bool
}

// Merged is the networks' looks merged (host.ts merged): up while any network a paired machine needs is up (all of
// them while none is paired), linked while one of those that is up is, every address's liveness, and the names
// from the first look that has them. Looks are in the order of networks.
func Merged(networks []Network, looks []Look, paired []PairedAt) MergedLook {
	ts := -1
	for i, n := range networks {
		if n.Provider() == "tailscale" {
			ts = i
			break
		}
	}
	var used []int
	has := func(i int) bool {
		for _, u := range used {
			if u == i {
				return true
			}
		}
		return false
	}
	for _, p := range paired {
		i := -1
		if p.Direct {
			for k, n := range networks {
				if n.TLS() {
					i = k
					break
				}
			}
		} else {
			host := hostOf(p.Address)
			for k, n := range networks {
				if !n.TLS() && n.Allows(host) {
					i = k
					break
				}
			}
			if i < 0 {
				i = ts
			}
		}
		if i >= 0 && !has(i) {
			used = append(used, i)
		}
	}
	on := used
	if len(on) == 0 {
		for i := range looks {
			on = append(on, i)
		}
	}
	var up, linked bool
	for _, i := range on {
		if l := looks[i]; l.Up {
			up = true
			linked = linked || !l.NotLinked
		}
	}
	m := MergedLook{Look: Look{Up: up, NotLinked: up && !linked, Online: map[string]bool{}}}
	for _, l := range looks {
		for k, v := range l.Online {
			m.Online[k] = v
		}
		if m.Names == nil && l.Names != nil {
			m.Names = l.Names
		}
	}
	m.TailscaleDown = ts >= 0 && has(ts) && !looks[ts].Up
	return m
}
