package github

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// GitHub jobs (hub.ts): the App registers each warm VM as a one-job, just-in-time self-hosted runner on its org,
// and deletes it once the VM ends. The VM executor asks through Hub; KeepWarm asks the engine for one warm VM of
// each kind while GitHub jobs are offered.

// Kinds are the warm VMs' kinds, in the order they are asked for.
var Kinds = []string{"linux", "macos"}

// RunnerMemoryGB is what each warm VM holds while it waits.
var RunnerMemoryGB = map[string]float64{"linux": 4, "macos": 8}

const (
	// Label is how workflows pick taskbox's runners. A box set to take no secrets registers under its own label, so
	// a workflow that holds secrets and asks for "taskbox" never lands there.
	Label          = "taskbox"
	NoSecretsLabel = "taskbox-no-secrets"
	ProbeEveryMs   = 5 * 60_000
	// WarmAgainMs: a warm VM that ended without a job isn't replaced for this long, so a bad image or a refusing
	// GitHub isn't retried every turn.
	WarmAgainMs = 60_000
	RunnerMax   = 400_000_000
)

// ToolsDir is taskbox's tools folder (setup/tart.ts toolsDir).
func ToolsDir(support string) string { return filepath.Join(support, "tools") }

// RunnerTarball is where the pinned actions runner for kind is kept.
func RunnerTarball(support, kind string, pin Pin) string {
	return filepath.Join(ToolsDir(support), "actions-runner-"+kind+"-"+pin.Version+".tar.gz")
}

func sha256Hex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func randomHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// EnsureRunners puts the pinned actions runner for each kind in the tools folder, downloaded from GitHub's own
// release and checked by hash. Idempotent: a copy already here with the right hash is kept. why: what failed.
// pins nil: RunnerPins.
func EnsureRunners(f Fetch, support string, pins map[string]Pin) (why string) {
	if pins == nil {
		pins = RunnerPins
	}
	if err := os.MkdirAll(ToolsDir(support), 0o700); err != nil {
		return err.Error()
	}
	for _, kind := range Kinds {
		pin := pins[kind]
		file := RunnerTarball(support, kind, pin)
		if b, err := os.ReadFile(file); err == nil && sha256Hex(b) == pin.Sha256 {
			continue
		}
		body, why := Get(f, pin.URL, RunnerMax, 900_000)
		if why != "" {
			return copy.Say("github.runner-offline", "version", pin.Version, "why", why)
		}
		if sha256Hex(body) != pin.Sha256 {
			return copy.Say("github.runner-mismatch", "version", pin.Version)
		}
		tmp := file + "." + randomHex(4)
		if err := os.WriteFile(tmp, body, 0o600); err != nil {
			return err.Error()
		}
		if err := os.Rename(tmp, file); err != nil {
			return err.Error()
		}
	}
	return ""
}

// HubDeps: Support is ~/Library/Application Support/taskbox, where the App's record and the tools are; Log takes a
// line and its level ("" or "warn").
type HubDeps struct {
	Sys     Sys
	Support string
	Log     func(msg, level string)
}

type token struct {
	value    string
	until    int64
	group    int64
	hasGroup bool
}

// Hub is the App's calls for runners. A refused key or a missing installation raises the github check (Needs you:
// Reconnect GitHub); a later call that works clears it. Safe for concurrent use; no lock is held while GitHub is asked.
type Hub struct {
	d          HubDeps
	mu         sync.Mutex
	tok        *token
	broken     string
	probedAt   int64
	quietUntil map[string]int64
}

func NewHub(d HubDeps) *Hub { return &Hub{d: d, quietUntil: map[string]int64{}} }

// WarmEnded: a warm VM of kind ended without a job.
func (h *Hub) WarmEnded(kind string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.quietUntil[kind] = h.d.Sys.Now() + WarmAgainMs
}

// Kinds are the kinds a new warm VM may start for now.
func (h *Hub) Kinds() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := []string{}
	for _, k := range Kinds {
		if h.quietUntil[k] <= h.d.Sys.Now() {
			out = append(out, k)
		}
	}
	return out
}

func (h *Hub) Image(kind string) string     { return RunnerImage[kind] }
func (h *Hub) MemoryGB(kind string) float64 { return RunnerMemoryGB[kind] }
func (h *Hub) Tarball(kind string) string   { return RunnerTarball(h.d.Support, kind, RunnerPins[kind]) }

// Ready: connected, with both runners here: only then is a warm VM worth starting. A key that can't be read just
// now still counts as connected.
func (h *Hub) Ready() bool {
	if c, why := ReadGithub(h.d.Support, h.d.Sys.Key); c == nil && why == "" {
		return false
	}
	for _, k := range Kinds {
		if _, err := os.Stat(h.Tarball(k)); err != nil {
			return false
		}
	}
	return true
}

// Failing is the checks the hub raises: github while GitHub refuses.
func (h *Hub) Failing() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.broken != "" {
		return []string{"github"}
	}
	return []string{}
}

// Probe: while the check fails nothing asks GitHub, so it is asked again every 5 min, to clear once reconnected.
func (h *Hub) Probe() {
	h.mu.Lock()
	if h.broken == "" || h.d.Sys.Now()-h.probedAt < ProbeEveryMs {
		h.mu.Unlock()
		return
	}
	h.probedAt = h.d.Sys.Now()
	h.mu.Unlock()
	if _, _, err := h.installationToken(); err != nil {
		h.d.Log("GitHub: "+err.Error(), "warn") // not copy: the error says it
	}
}

// Recheck: GitHub's installation read well just now (proveGithub), so a raised check is proved again at once, not
// in 5 min.
func (h *Hub) Recheck() {
	h.mu.Lock()
	if h.broken == "" {
		h.mu.Unlock()
		return
	}
	h.probedAt = 0
	h.mu.Unlock()
	h.Probe()
}

func (h *Hub) fail(why string) error {
	h.mu.Lock()
	news := h.broken != why
	h.broken = why
	h.probedAt = h.d.Sys.Now()
	h.tok = nil
	h.mu.Unlock()
	if news {
		h.d.Log(copy.Say("github.needs-you", "why", why), "warn")
	}
	return errors.New(why)
}

func (h *Hub) installationToken() (tok, org string, err error) {
	got, why := ReadGithub(h.d.Support, h.d.Sys.Key)
	if why != "" {
		return "", "", errors.New(why)
	}
	if got == nil {
		return "", "", h.fail(copy.Say("need.github"))
	}
	org, slug := got.Rec.Org, got.Rec.Slug
	h.mu.Lock()
	if h.tok != nil && h.tok.until > h.d.Sys.Now() {
		v := h.tok.value
		h.mu.Unlock()
		return v, org, nil
	}
	h.mu.Unlock()
	app := NewAppClient(h.d.Sys, nil, got.Rec.AppID, got.Pem)
	r, err := app.Installations()
	if err != nil {
		return "", "", err
	}
	if r.Status == 401 {
		return "", "", h.fail(copy.Say("github.key-refused", "slug", slug))
	}
	var list []Installation
	ok := false
	if r.OK() {
		list, ok = InstallationsOf(BodyOf(r))
	}
	if !ok {
		return "", "", errors.New(copy.Say("github.answered-installations", "status", r.Status, "slug", slug))
	}
	one, bad := InstallationProblem(list, org, slug)
	if bad != nil {
		return "", "", h.fail(slug + ": " + bad.Why)
	}
	t, err := app.Call("POST", "/app/installations/"+strconv.FormatInt(one.ID, 10)+"/access_tokens", nil)
	if err != nil {
		return "", "", err
	}
	b := object(BodyOf(t))
	if t.Status == 401 || t.Status == 404 {
		return "", "", h.fail(copy.Say("github.installation-refused", "slug", slug, "org", org))
	}
	value, isStr := b["token"].(string)
	if !t.OK() || !isStr {
		return "", "", errors.New(copy.Say("github.answered-token", "status", t.Status))
	}
	now := h.d.Sys.Now()
	// Used until 5 min before it expires (an hour after it was made).
	until := now + 3_600_000
	if s, ok := b["expires_at"].(string); ok {
		if at, err := time.Parse(time.RFC3339, s); err == nil {
			until = at.UnixMilli()
		}
	}
	h.mu.Lock()
	h.tok = &token{value: value, until: until - 5*60_000}
	again := h.broken != ""
	h.broken = ""
	h.mu.Unlock()
	if again {
		h.d.Log(copy.Say("github.answers-again"), "")
	}
	return value, org, nil
}

func (h *Hub) orgCall(method string, path func(org string) string, body any) (Response, error) {
	tok, org, err := h.installationToken()
	if err != nil {
		return Response{}, err
	}
	return APICall(h.d.Sys.Fetch, method, path(pathPart(org)), tok, body)
}

// group is the runner group, read (and made if missing) once per installation token: one that lets public
// repositories in raises the github check, and no runner registers.
func (h *Hub) group() (int64, error) {
	tok, org, err := h.installationToken()
	if err != nil {
		return 0, err
	}
	h.mu.Lock()
	if h.tok != nil && h.tok.value == tok && h.tok.hasGroup {
		id := h.tok.group
		h.mu.Unlock()
		return id, nil
	}
	h.mu.Unlock()
	g, err := RunnerGroupFor(h.d.Sys.Fetch, tok, org)
	if err != nil {
		return 0, err
	}
	if g.Why != "" {
		return 0, h.fail(g.Why)
	}
	if g.Status != 0 {
		return 0, errors.New(copy.Say("github.group-unread", "status", g.Status, "org", org))
	}
	h.mu.Lock()
	if h.tok != nil && h.tok.value == tok {
		h.tok.group, h.tok.hasGroup = g.Group.ID, true
	}
	h.mu.Unlock()
	return g.Group.ID, nil
}

// Jit is a one-job runner for the VM vm: its encoded config and its id. A box set to take no secrets registers
// under its own label.
func (h *Hub) Jit(vm, kind string, noSecrets bool) (encoded string, runnerID int64, err error) {
	system := "macOS"
	if kind == "linux" {
		system = "Linux"
	}
	label := Label
	if noSecrets {
		label = NoSecretsLabel
	}
	group, err := h.group()
	if err != nil {
		return "", 0, err
	}
	r, err := h.orgCall("POST", func(org string) string { return "/orgs/" + org + "/actions/runners/generate-jitconfig" }, js.Obj{{K: "name", V: vm}, {K: "runner_group_id", V: group}, {K: "labels", V: []string{"self-hosted", system, "ARM64", label}}, {K: "work_folder", V: "_work"}})
	if err != nil {
		return "", 0, err
	}
	b := object(BodyOf(r))
	enc, isStr := b["encoded_jit_config"].(string)
	id, ok := safeInt(object(b["runner"])["id"])
	if r.Status != 201 || !isStr || !ok {
		return "", 0, errors.New(copy.Say("github.answered-runner", "status", r.Status))
	}
	return enc, id, nil
}

// RunnerGone is whether GitHub has let the runner go: deleted (a one-job runner goes once its job ends) or offline,
// which is how GitHub ends a job whose runner stopped answering. known false: GitHub couldn't say.
func (h *Hub) RunnerGone(id int64) (gone, known bool) {
	r, err := h.orgCall("GET", runnerPath(id), nil)
	if err != nil {
		return false, false
	}
	if r.Status == 404 {
		return true, true
	}
	if !r.OK() {
		return false, false
	}
	s, ok := object(BodyOf(r))["status"].(string)
	return ok && s == "offline", ok
}

// DeleteRunner is true once the runner is gone from GitHub, whether this deleted it or it was gone already.
func (h *Hub) DeleteRunner(id int64) (bool, error) {
	r, err := h.orgCall("DELETE", runnerPath(id), nil)
	if err != nil {
		return false, err
	}
	return r.Status == 204 || r.Status == 404, nil
}

func runnerPath(id int64) func(string) string {
	return func(org string) string { return fmt.Sprintf("/orgs/%s/actions/runners/%d", org, id) }
}

// Warmer is what KeepWarm asks of the hub.
type Warmer interface {
	Ready() bool
	MemoryGB(kind string) float64
	Kinds() []string
}

// WarmName is a new warm VM's name (work/vm.ts warmName).
func WarmName() string { return "tb-warm-" + randomHex(4) }

// KeepWarm: one warm VM of each kind waits for GitHub while the box offers GitHub jobs and its connection is proved.
// unwanted is the engine's own rule, engine.WarmUnwanted(m): why no warm VM should be there now, or "". The engine judges
// each ask (room, pause, checks, update) and refuses what can't start. name nil: WarmName.
func KeepWarm(m *engine.Model, unwanted string, hub Warmer, name func() string) []engine.Event {
	if unwanted != "" || !hub.Ready() {
		return nil
	}
	if name == nil {
		name = WarmName
	}
	have := map[string]bool{}
	for w := range m.Warm.Values() {
		have[w.Kind] = true
	}
	var out []engine.Event
	for _, k := range hub.Kinds() {
		if !have[k] {
			out = append(out, engine.Event{Type: "warm-wanted", VM: name(), Kind: k, MemoryGB: hub.MemoryGB(k)})
		}
	}
	return out
}
