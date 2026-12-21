// Package host is what the background process reads from this Mac (host.ts): Apple's own tools by full path, read
// only. Every macOS setting is shown as a check, never changed. Tests use a fake.
package host

import (
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/nets"
)

// Need is how a service's need (Tart, GitHub) was judged: its state and words. Blip: it failed in a way that may
// pass by itself (GitHub not reached, or a server error).
type Need struct {
	State  string
	Detail string
	Blip   bool
}

// Setup is what setup and the CLI's socket read from this Mac and open on it (host.ts SetupHost). Each method may
// block: the agent calls them off its loop, or a test's bridge answers them. Where the TypeScript's method is
// optional, the one here gives what service.ts does without it.
type Setup interface {
	MacOS() int
	// Account is the account taskbox runs as, or why it couldn't be read.
	Account() (engine.Account, string)
	// Accounts is this Mac's people's accounts (UID 501 and up, none of macOS's own), or why not.
	Accounts() ([]engine.Account, string)
	// OpenUsers opens System Settings at Users & Groups, where the person adds an account.
	OpenUsers()
	// AccountGone: the account bound earlier is no longer on this Mac with the same GeneratedUID.
	AccountGone(a engine.Account) bool
	// Checks is this Mac's settings, read and never changed: each failed one with its fix, and each result shown.
	Checks(o engine.Offers) (failed, shown []string)
	// Tailscale is setup's tailscale step as the network reads it: "up", "no-app" or "not-up".
	Tailscale() string
	// Nearby is the network's machines, read now, for Add a Mac.
	Nearby(withoutTailscale bool) nets.NetworkRead
	// DirectAddress is this Mac's address on the direct path, to type on another Mac; "" for none.
	DirectAddress() string
	// Lan is the line Add a Mac shows until macOS allows Local Network access; "" for none.
	Lan() string
	// DialDirect brings a dial the person started through macOS's Local Network permission (lan.ts).
	DialDirect(address string, do func() error, cancelled func() bool) error
	// Discover and Undiscover: Add a Mac is open, or closed, for one opener (Bonjour, bonjour.ts).
	Discover(opener string)
	Undiscover(opener string)
	// NewTLSKey sets the unreadable TLS key file aside, so a new one is made: what was said, or why not.
	NewTLSKey() (said string, ok bool)
	// InstallTailscale opens what the network needs next and says what the person does there.
	InstallTailscale() string
	Tools(o engine.Offers) Need
	// Github reads GitHub again; progress shows a read that's met while the runners download.
	Github(progress func(detail string)) Need
	// RecheckPerson: the person accepted this Mac's approval key in the app; read it again now.
	RecheckPerson()
}
