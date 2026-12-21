package service

import (
	"context"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/app"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/github"
	"github.com/seams-is/taskbox/go/internal/host"
	"github.com/seams-is/taskbox/go/internal/hostwork"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/keys"
	"github.com/seams-is/taskbox/go/internal/life"
	"github.com/seams-is/taskbox/go/internal/nets"
	"github.com/seams-is/taskbox/go/internal/peer"
	"github.com/seams-is/taskbox/go/internal/run"
	"github.com/seams-is/taskbox/go/internal/security"
	"github.com/seams-is/taskbox/go/internal/shell"
)

// awaitHost is a host that blocks, called holding the loop: each read goes off it.
type awaitHost struct {
	l *agent.Loop
	h agent.Host
}

func (a awaitHost) Facts() (agent.HostFacts, error) {
	type r struct {
		f   agent.HostFacts
		err error
	}
	x := agent.Await(a.l, func() r { f, err := a.h.Facts(); return r{f, err} })
	return x.f, x.err
}

func (a awaitHost) Boot() (string, error) { return a.h.Boot() }

// awaitKey is the Secure Enclave's key, whose signs wait on a program: each goes off the loop.
type awaitKey struct {
	l *agent.Loop
	k agent.DeviceKey
}

func (a awaitKey) Key() string { return a.k.Key() }
func (a awaitKey) Sign(message, namespace string) (string, error) {
	type r struct {
		s   string
		err error
	}
	x := agent.Await(a.l, func() r { s, err := a.k.Sign(message, namespace); return r{s, err} })
	return x.s, x.err
}

// runHost is this Mac read for real, with what only the running process knows: the direct path, Bonjour, the
// person key, GitHub's and host work's checks, and the TLS key.
type runHost struct {
	*host.Real
	direct   *nets.Direct
	lan      *nets.LocalNetwork
	bonjour  *nets.Bonjour
	openers  *nets.Openers
	discover func()
	extra    func() []string
	tlsKey   func() (string, bool)
	recheck  func()
}

func (h *runHost) Facts() (agent.HostFacts, error) {
	f, err := h.Real.Facts()
	if err != nil {
		return f, err
	}
	failing := append(append([]string{}, deref2(f.Facts.Failing)...), h.extra()...)
	f.Facts.Failing = &failing
	return f, nil
}

func deref2(p *[]string) []string {
	if p == nil {
		return nil
	}
	return *p
}

func (h *runHost) DirectAddress() string {
	if l := h.direct.Listen(); len(l) > 0 {
		return l[0]
	}
	return ""
}

// Lan: Bonjour's own refusal says why the list stays empty; else the line before macOS can ask.
func (h *runHost) Lan() string {
	if h.bonjour.Denied() {
		return copy.Say("bonjour.denied")
	}
	return h.lan.Line()
}
func (h *runHost) Discover(opener string) {
	h.openers.Open(opener, time.Now().UnixMilli()+agent.PairWindowMs)
	h.discover()
}
func (h *runHost) Undiscover(opener string) { h.openers.Close(opener); h.discover() }
func (h *runHost) DialDirect(address string, do func() error, cancelled func() bool) error {
	return h.lan.DialTo(address, do, cancelled)
}
func (h *runHost) NewTLSKey() (string, bool) { return h.tlsKey() }
func (h *runHost) RecheckPerson()            { h.recheck() }

// RunAgent is the LaunchAgent's process, put together from this Mac's real parts. exe: the engine's own file. Work
// executors, Tart, Connect GitHub and Sparkle's updates are the TypeScript build's until this one ships; here they
// say they aren't wired.
func RunAgent(exe, version string) int {
	home, _ := os.UserHomeDir()
	dev := shell.Dev == "true"
	name := filepath.Base(filepath.Dir(shell.PathsFor(home).Socket))
	paths := agent.PathsFor(home, "", name)
	uid := os.Getuid()
	clock := agent.RealClock{}
	now := clock.Now
	l := &agent.Loop{}
	var made *agent.Agent
	secrets := func() []string { return nil }
	log := agent.AgentLog(paths.Log, now, func() []string { return secrets() }, 0)
	logLine := func(s string) { log(s, "info", nil) }
	// A task that broke is logged plainly, with where to report it, and the agent keeps running.
	l.Panicked = func(why string) { log(copy.Say("agent.unhandled", "why", js.Slice(why, 500)), "bug", nil) }
	ticker := agent.NewTicker(l, clock, agent.TurnMs)
	var running *Running
	leaving := false
	// Its app gone, or not the installed one: it stops cleanly and stays stopped; the app starts it again.
	watchBundle := func() {
		why := life.Vanished(exe, dev, life.Exists, home)
		if why == "" || leaving {
			return
		}
		leaving = true
		log(why, "info", nil)
		if running != nil {
			running.Agent.Halt(copy.Say("service.app-gone"))
		}
		os.Exit(0)
	}
	l.Run(func() {
		watchBundle()
		ticker.Every(2*agent.TurnMs, watchBundle)
	})
	if !dev {
		life.DropOldUpdater(filepath.Join(paths.Dir, "app"), paths.Marker)
	}
	os.RemoveAll(filepath.Join(paths.Dir, "work", "host-pids"))
	offers := func() engine.Offers {
		if made == nil || made.Model == nil {
			return engine.Offers{}
		}
		return made.Model.Settings.Offers
	}
	// Read off the loop by the host's facts: a copy taken on it.
	paired := func() []nets.PairedAt {
		var out []nets.PairedAt
		if made == nil {
			return out
		}
		l.Run(func() {
			for p := range made.Model.Machines.Values() {
				if ad := made.Shell.Addresses[p.ID]; p.State == "ready" && ad != "" {
					_, direct := made.Shell.Certs[p.ID]
					out = append(out, nets.PairedAt{Address: ad, Direct: direct})
				}
			}
		})
		return out
	}
	selfName := ""
	tailscale := nets.TailscaleNetwork(nets.TailscaleDeps{TailnetDeps: nets.TailnetDeps{Run: run.Real, Exists: life.Exists}, Now: now})
	appPath := shell.BundleOf(exe)
	bonjour := nets.NewBonjour(nets.BonjourDeps{App: appPath, Spawn: nets.SpawnProcess, Now: now, Log: logLine})
	openers := &nets.Openers{}
	direct := nets.DirectNetwork(nets.DirectDeps{Interfaces: nets.SystemInterfaces, Now: now, Found: func(keep func(string) bool) []nets.Node { return bonjour.Machines(selfName, keep) }})
	lan := nets.NewLocalNetwork(nets.LanDeps{
		Probe: nets.UDPProbe, Sleep: func(ms int64) { time.Sleep(time.Duration(ms) * time.Millisecond) }, Now: now, Direct: direct.Allows,
		Resolve: func(n string) string {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			ips, err := net.DefaultResolver.LookupIP(ctx, "ip4", n)
			if err != nil || len(ips) == 0 {
				return ""
			}
			return ips[0].String()
		},
	})
	// Advertises and looks while Add a Mac has asked within the pairing window and the direct listener is up.
	var pairingOpen func() bool
	discoverTurn := func() {
		if pairingOpen != nil && openers.Any(now()) && pairingOpen() {
			bonjour.Want(&nets.Advert{Name: selfName, Port: peer.PeerPort, Interfaces: direct.Interfaces()})
		} else {
			bonjour.Want(nil)
		}
	}
	l.Run(func() { ticker.Every(agent.TurnMs, discoverTurn) })
	networks := []nets.Network{tailscale, direct}
	hub := github.NewHub(github.HubDeps{Sys: github.Sys{Now: now, Fetch: github.HTTPFetch(), Key: github.KeychainKey(github.KeyItem(name))}, Support: paths.Dir, Log: func(m, lv string) { log(m, lv, nil) }})
	base := host.NewReal(host.RealDeps{Run: run.Real, Home: home, Offers: offers, Paired: paired, Now: now, Networks: networks})
	trust := app.Release
	if dev {
		trust = app.StandIn
	}
	client := hostwork.Client(exe, appPath)
	hostWatch := hostwork.NewHostWatch(hostwork.New(hostwork.RealProcs{After: clock.After}, client, hostwork.UserHomes), now, func(t, lv string) { log(t, lv, nil) })
	key, err := keys.EnclaveKey(run.Real, paths.Key, keys.Options{UID: uid, Sleep: func(ms int64) { time.Sleep(time.Duration(ms) * time.Millisecond) }, Log: logLine})
	if err != nil {
		log(copy.Say("agent.cant-start", "why", err.Error()), "bug", nil)
		return 1
	}
	// The person key, from the app, which alone reads it from its protected keychain.
	reader := keys.NewPersonReader(func() *keys.PersonAnswer { return keys.AppPersonKey(run.Real, appPath, home, trust, logLine) }, now, 0)
	<-reader.Again(true)
	handover := func() *agent.Handover {
		for _, f := range agent.HandoverFiles {
			if life.Exists(filepath.Join(paths.Key, f)) {
				if k := reader.Now(); k != nil {
					return agent.HandoverOf(k.HandoverLine)
				}
				return nil
			}
		}
		return nil
	}
	person := func() string {
		k := reader.Now()
		if k == nil || k.Changed {
			reader.Again(false)
		}
		if k == nil || k.Changed {
			return ""
		}
		return k.Key
	}
	// The direct path's TLS identity. One that can't be read turns off only the direct path.
	tlsFile := filepath.Join(paths.Key, peer.TLSFile)
	id, terr := peer.LoadIdentity(tlsFile, now())
	tlsWhy := ""
	if terr != nil {
		id, tlsWhy = nil, terr.Error()
		log(tlsWhy, "warn", nil)
	}
	restart := func() {
		if running != nil {
			running.Stop()
		}
		os.Exit(RestartExit)
	}
	h := &runHost{Real: base, direct: direct, lan: lan, bonjour: bonjour, openers: openers, discover: func() { l.Go(discoverTurn) }}
	h.extra = func() []string {
		var out []string
		out = append(out, hub.Failing()...)
		signing := false
		if hv := handover(); hv != nil && hv.State == "due" && made != nil {
			l.Run(func() {
				for p := range made.Model.Machines.Values() {
					signing = signing || p.State == "ready"
				}
			})
		}
		out = append(out, keys.PersonFailing(reader, signing)...)
		if tlsWhy != "" {
			out = append(out, "tls-key")
		}
		return append(out, hostWatch.Failing(offers().Host)...)
	}
	h.recheck = func() {
		if k := reader.Now(); k == nil || k.Changed || (k.HandoverLine != "" && handover() != nil && handover().State == "due") {
			reader.Again(true)
		}
	}
	// Check tls-key's one-step fix: the unreadable file is set aside (kept, never deleted), and taskbox restarts
	// once no work runs, making a new one. Macs paired directly pinned the old certificate: they are named.
	h.tlsKey = func() (string, bool) {
		if tlsWhy == "" {
			return copy.Say("tls.key-fine"), false
		}
		aside := tlsFile + ".damaged-" + strings.NewReplacer(":", "-", ".", "-").Replace(isoTime(now()))
		if life.Exists(tlsFile) {
			if err := os.Rename(tlsFile, aside); err != nil {
				return copy.Say("tls.cant-set-aside", "file", tlsFile, "why", err.Error()), false
			}
		}
		var said string
		var ok bool
		l.Run(func() {
			a := made
			var redo []string
			for p := range a.Model.Machines.Values() {
				if _, has := a.Shell.Certs[p.ID]; p.State == "ready" && has {
					redo = append(redo, p.Name)
				}
			}
			r := a.Restart(a.Model.Self.ID, false)
			then := copy.Say("tls.none-to-redo")
			if len(redo) > 0 {
				then = copy.Say("tls.pair-again", "macs", strings.Join(redo, ", "))
			}
			if r.OK {
				said, ok = copy.Say("tls.new-key", "aside", aside, "then", then, "restart", r.Said), true
			} else {
				said = r.Why
			}
		})
		return said, ok
	}
	var restarter *life.Restarter
	if !dev && appPath != "" {
		restarter = life.NewRestarter(life.RestartDeps{Run: run.Real, App: appPath, Version: version, Model: func() *engine.Model { return made.Model }, Log: logLine, Restart: restart})
	}
	carries := tailscale.(nets.Carrier)
	transport := Transport{L: l, T: peer.NewTransport(func(ip string) bool {
		for _, n := range networks {
			if n.Allows(ip) {
				return true
			}
		}
		return false
	}, direct.Allows, carries.Carries)}
	nameRead := base.Name()
	selfName = nameRead
	p := Parts{
		Paths: paths, Clock: clock, Loop: l, Ticker: ticker, UID: uid, Caller: security.CallerCheck(appPath, dev, security.CodeOf), Key: awaitKey{l, key}, Person: person, Handover: handover,
		Host: awaitHost{l, h}, Setup: h, Name: nameRead, Networks: []Net{readsNet{tailscale}, readsNet{direct}}, TLS: id, Transport: transport,
		Binding: FileBinding(paths.Binding, MachineBinding, 0), Unregister: func() error {
			agent.Await(l, func() int { life.UnregisterViaApp(run.Real, appPath, log); return 0 })
			return nil
		}, Log: log,
		PeerPort: peer.PeerPort, Version: version, GithubKey: forgetter{github.KeyItem(name)}, Pid: os.Getpid(),
		Made: func(a *agent.Agent) {
			made = a
			secrets = func() []string { var s []string; l.Run(func() { s = a.LiveSecrets() }); return s }
		},
		Exit: func() { os.Exit(0) },
		// A dev build is its own app, with no pkg and no CLI link: its CLI is the engine inside it.
		About: func() (agent.MacPart, error) {
			r := agent.AboutReads{UID: uid, Exe: exe, Label: life.Label(), Identity: "release", App: appPath, CLI: life.CLILink, PkgID: "is.seams.taskbox",
				TartPath: github.TartPath(paths.Dir), TartVer: github.TartPin.Version, Softnet: func() bool { return host.SoftnetReady(host.SoftnetPath) },
				Tailscale: base.Tailscale, Address: func() string { return first(tailscale.Listen()) }, Direct: direct.Listen}
			if dev {
				r.Identity, r.CLI, r.PkgID = "dev", exe, ""
			}
			return agent.Await(l, func() agent.MacPart { return agent.ReadMac(r) }), nil
		},
	}
	if hn, err := os.Hostname(); err == nil {
		p.Hostname = hn
	}
	if restarter != nil {
		p.Restarter = restarter
		p.Update = func() js.Obj { return agent.Await(l, func() js.Obj { return life.CheckNow(run.Real).Obj() }) }
	}
	// Only under launchd, which starts it again (KeepAlive); run by hand, it would only stop.
	if os.Getenv("XPC_SERVICE_NAME") == life.Label() {
		p.Restart = restart
	}
	running, err = StartShell(p)
	if err != nil {
		log(copy.Say("agent.cant-start-state", "why", err.Error()), "bug", nil)
		return 1
	}
	a := running.Agent
	pairingOpen = func() bool { return a.Peers.OpenForPairing() && a.Peers.TLS != nil }
	l.Run(func() {
		// GitHub jobs: one warm runner VM of each kind waits while they're offered.
		ticker.Every(agent.TurnMs, func() {
			l.Go(func() {
				agent.Await(l, func() struct{} { hub.Probe(); return struct{}{} })
				for _, f := range github.KeepWarm(a.Model, engine.WarmUnwanted(a.Model), hub, github.WarmName) {
					a.Fact(&f)
				}
			})
		})
		if restarter != nil {
			ticker.Every(agent.TurnMs, func() { l.Go(restarter.Turn) })
		}
	})
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	<-sig
	bonjour.Stop()
	running.Stop()
	return 0
}

func first(s []string) string {
	if len(s) == 0 {
		return ""
	}
	return s[0]
}

// readsNet is a network as the shell listens on it.
type readsNet struct{ nets.Network }

// forgetter is the GitHub App's key item, which Remove deletes.
type forgetter struct{ i security.Item }

func (f forgetter) Forget() error { return f.i.Forget() }
