package agent

import (
	"encoding/json"
	"path/filepath"
	"slices"

	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/peer"
)

// Paths is where the background process keeps its files (store.ts Paths).
type Paths struct {
	Dir     string `json:"dir"` // ~/Library/Application Support/taskbox: the user's own, 0700
	State   string `json:"state"`
	Socket  string `json:"socket"`
	Items   string `json:"items"` // each item's payload and outputs
	Key     string `json:"key"`   // this Mac's device key handle (the Secure Enclave holds the key itself)
	Marker  string `json:"marker"`
	Binding string `json:"binding"`
	Log     string `json:"log"`
}

// PathsFor is store.ts pathsFor: dir "" is ~/Library/Application Support/taskbox (a dev build's own name).
func PathsFor(home, dir, name string) Paths {
	if dir == "" {
		dir = filepath.Join(home, "Library", "Application Support", name)
	}
	return Paths{
		Dir:     dir,
		State:   filepath.Join(dir, "state.json"),
		Socket:  filepath.Join(dir, "agent.sock"),
		Items:   filepath.Join(dir, "items"),
		Key:     filepath.Join(dir, "key"),
		Marker:  filepath.Join(dir, "updating.json"),
		Binding: filepath.Join(dir, "binding.json"),
		Log:     filepath.Join(home, "Library", "Logs", name, "agent.log"),
	}
}

// Log is what taskbox logs with (diagnose.ts Log): a line in words, how bad it is ("" is info; "bug": one to
// report), and anything to filter it by.
type Log func(msg, level string, attrs js.Obj)

// HostFacts is what the agent reads from this Mac each turn (agent.ts Host facts): the engine's facts, each address
// the network lists (online or not), and each name's one address.
type HostFacts struct {
	Facts     engine.FactsPatch
	Addresses map[string]bool   // nil: not read
	Names     map[string]string // nil: not read
}

// Every interface here is called holding the loop, as the TypeScript calls them on its one thread: a call that waits
// (a program, the network) waits with Await or a Future, which lets the loop go meanwhile.

// Host is what the agent reads from this Mac, all of it read-only.
type Host interface {
	Facts() (HostFacts, error)
	Boot() (string, error) // kern.boottime: tells a crash restart from a reboot
}

// Saw is told, on first contact, the certificate the address presented and where it resolved (peer.Saw).
type Saw = func(cert, at string)

// Transport is how Macs reach each other (agent.ts Transport): a signed envelope out, the signed reply back, or an
// error when the Mac isn't reached. cert: the certificate pinned for the machine there.
type Transport interface {
	Post(address string, e Envelope, timeoutMs int64, cert string) (json.RawMessage, error)
	Hello(address string, timeoutMs int64, saw Saw) (json.RawMessage, error)
	Upload(address string, e Envelope, file string, timeoutMs int64, cert string) (json.RawMessage, error)
	Download(address string, e Envelope, file string, timeoutMs int64, cert string) (json.RawMessage, error)
	// TLS is whether an address is on the direct path, so pairing there binds and pins its certificate.
	TLS(address string) bool
	// Probe is a bare TCP connect to the address's port: "open", "refused", "timeout", or "" (not told apart).
	Probe(address string, timeoutMs int64) string
}

// Unreached is what a transport's error says, for unreachedWhy: its name (TimeoutError, AbortError), its code, its
// message, and whether it was dialled on the direct path.
type Unreached struct {
	Name, Code, Message string
	Direct              bool
}

func (u *Unreached) Error() string { return u.Message }

// WorkEffects are the effects that run work; every other effect is the shell's (effects.ts WORK_EFFECTS).
var WorkEffects = []string{"start-item", "clean-up", "start-service", "close-service", "force-stop", "stop-vm", "start-warm", "delete-stale-runners"}

// WorkFacts are the facts an executor may report; anything else is refused as a bug.
var WorkFacts = []string{
	"item-up", "item-start-failed", "item-no-room", "item-finished", "item-over-limit", "item-lost", "item-beat", "item-progress", "cleaned-up", "warm-wanted", "warm-gone", "warm-took-job",
	"service-live", "service-check", "service-start-failed", "service-beat", "service-lost", "service-closed",
}

func isWorkEffect(do string) bool { return slices.Contains(WorkEffects, do) }

// VMSeen is one of taskbox's VMs as an executor sees it (effects.ts VmSeen).
type VMSeen struct {
	Name     string `json:"name"`
	State    string `json:"state"`
	Progress string `json:"progress,omitempty"`
	Pid      int    `json:"pid,omitempty"`
}

// ExecutorCtx is what an executor reads of the agent and reports to it (effects.ts ExecutorCtx).
type ExecutorCtx interface {
	Now() int64
	Item(id string) *engine.Item
	Service(id string) *engine.Service
	Me() string
	NameOf(id string) string
	Payload(id string) json.RawMessage // nil: none
	Dir(id string) string
	Report(f engine.Event)
	Log(msg, level string, attrs js.Obj)
}

// Executor runs work (effects.ts Executor): handed an effect, it does it and reports what it sees as facts.
type Executor interface {
	Name() string
	Handles() []string
	// Takes is whether it takes this effect: for start-item, by the item's kind.
	Takes(e engine.Effect, ctx ExecutorCtx) bool
	// Handle does the effect, or starts it and returns; its error is logged as a bug and changes nothing.
	Handle(e engine.Effect, ctx ExecutorCtx) error
	// Alive: at agent start, the item ids and warm VM names whose VM or process still runs.
	Alive(ctx ExecutorCtx) ([]string, error)
	// Halt stops everything it runs, now, reporting nothing: its app is gone.
	Halt() error
	// Observe: each turn, what it sees on the host (every running VM); has false when it observes nothing.
	Observe(ctx ExecutorCtx) (vms []engine.VM, has bool, err error)
	// VMs: every VM of taskbox's it sees or is making, for taskbox vm list.
	VMs() ([]VMSeen, error)
}

// Lifecycle is the install's own effects: the updater, the installer's removal and the app's windows (lifecycle.ts).
type Lifecycle interface {
	Handle(e engine.Effect, report func(engine.Event)) error
	// Plan is Remove's choice (remove-data.ts), or ok false when it can't be read here.
	Plan() (plan json.RawMessage, ok bool)
}

// Deps is everything the agent is made of (agent.ts AgentDeps). Nil funcs are what TypeScript leaves undefined.
type Deps struct {
	Paths     Paths
	Clock     Clock
	Loop      *Loop
	Self      engine.Self
	Version   string
	Key       DeviceKey
	Person    func() string    // this Mac's person key from Taskbox.app, "" while there is none
	Handover  func() *Handover // the person key from before rc.6, until its handover is done
	Host      Host
	Transport Transport
	Executors []Executor
	Lifecycle Lifecycle
	Notify    func(text string)
	Log       Log
	// Update: taskbox update here, or asked by a paired Mac: Taskbox's Sparkle checks now.
	Update func() js.Obj
	// About: what the Mac itself says, read now; nil: only what the agent knows.
	About func() (MacPart, error)
	// Restart ends this process cleanly; launchd starts it again. Nil: it can't restart itself.
	Restart    func()
	RestartDue func() string
	// Connect: Connect GitHub in the person's browser, reporting what comes back.
	Connect   func(e engine.Effect, report func(engine.Event)) error
	Stats     func() ProcStats
	AppStats  func(pid int) (AppFigures, bool)
	OtlpFetch PostFetch
	Ticker    *Ticker
	Hostname  string // os.hostname, for OTLP's host.name
	Pid       int
}

// DeviceKey is this Mac's device key: its key line, and a signature over a message under a namespace. Sign is
// called holding the loop and may wait (Future.Wait) for the Secure Enclave.
type DeviceKey = peer.DeviceKey

// Envelope is a signed message as it travels (wire.ts Envelope).
type Envelope = peer.Envelope
