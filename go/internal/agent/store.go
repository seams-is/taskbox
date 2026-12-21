package agent

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// The one state file (store.ts): the engine's stored model plus the shell's own small records, written whole and
// atomically (a temp file, fsync, rename, fsync the folder), so a crash or power cut leaves the old file or the new
// one. The copy before each save stays beside it (state.prev.json), so a state file damaged on disk is recovered
// from it, losing only the last change.

// ShellRecord is the shell's own records beside the model: where each paired Mac answers, and the agent's starts.
type ShellRecord struct {
	Addresses map[string]string `json:"addresses"` // machine id: host or host:port it answers at
	Starts    []int64           `json:"starts"`    // starts that followed a crash
	Running   bool              `json:"running"`   // set while the agent runs; still set at the next start means it crashed
	Boot      string            `json:"boot"`      // the boot it ran in (kern.boottime)
	// Set later, so after those, in the order TypeScript's object gets them (load spreads the file over a fresh one).
	Certs    map[string]string `json:"certs,omitzero"`     // machine id: its TLS certificate, pinned at pairing on the direct path
	Handover string            `json:"handover,omitempty"` // the person key paired Macs were marked to be handed over to, or "lost"
	Instance string            `json:"instance,omitempty"` // OTel's service.instance.id: a random UUID, made once
}

func FreshShell() *ShellRecord {
	return &ShellRecord{Addresses: map[string]string{}, Starts: []int64{}}
}

// PrevOf is the copy saved just before the latest.
func PrevOf(path string) string { return strings.TrimSuffix(path, ".json") + ".prev.json" }

var damagedRe = regexp.MustCompile(`^state\.damaged-.+\.json$`)

// DamagedKeptMs is how long a state file taskbox couldn't read is kept beside the state, for a bug report.
const DamagedKeptMs = 30 * 24 * 3600_000

// DropDamaged deletes the kept files older than DamagedKeptMs; it returns those deleted.
func DropDamaged(dir string, now int64) []string {
	names, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range names {
		if !damagedRe.MatchString(e.Name()) {
			continue
		}
		f := filepath.Join(dir, e.Name())
		st, err := os.Stat(f)
		if err != nil || now-st.ModTime().UnixMilli() < DamagedKeptMs {
			continue
		}
		if os.Remove(f) == nil {
			out = append(out, f)
		}
	}
	return out
}

// Save writes the state whole and atomically.
func Save(path string, m *engine.Model, shell *ShellRecord) error {
	text := append(js.Marshal(js.Obj{{K: "v", V: 1}, {K: "model", V: engine.Stored(m)}, {K: "shell", V: shell}}), '\n')
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp-%d", path, os.Getpid())
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(text)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	keepPrevious(path)
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	d, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// keepPrevious makes the state file as it stands the previous copy, in one rename; with no state file the last copy stays.
func keepPrevious(path string) {
	prev := PrevOf(path)
	tmp := fmt.Sprintf("%s.tmp-%d", prev, os.Getpid())
	os.Remove(tmp)
	if os.Link(path, tmp) != nil || os.Rename(tmp, prev) != nil {
		os.Remove(tmp)
	}
}

// Damaged is what load recovered from when the state file couldn't be read: the copy before it ("previous") or
// nothing ("fresh"); kept: where the files it couldn't read are now; why: what was wrong.
type Damaged struct {
	From string
	Kept []string
	Why  string
}

// Loaded is a state read: the model, the shell's records, and how it was recovered, if it was.
type Loaded struct {
	Model   *engine.Model
	Shell   *ShellRecord
	Damaged *Damaged
}

type unreadable struct{ why string }

func (u *unreadable) Error() string { return u.why }

// Load reads the state: nil when there is none yet. A file that is there but can't be read is kept aside as
// state.damaged-TIME.json, and the state comes from the copy before it or, when that can't be read either, afresh.
func Load(path string, self engine.Self, version string, now int64) (*Loaded, error) {
	got, err := read(path, self, version, now)
	var u *unreadable
	if !errors.As(err, &u) {
		return got, err
	}
	why := u.why
	kept, err := keepAside(path, now, "")
	if err != nil {
		return nil, err
	}
	keptAll := []string{kept}
	prev := PrevOf(path)
	got, err = read(prev, self, version, now)
	if err == nil && got != nil {
		got.Damaged = &Damaged{From: "previous", Kept: keptAll, Why: why}
		return got, nil
	}
	if errors.As(err, &u) {
		k, kerr := keepAside(prev, now, "-previous")
		if kerr != nil {
			return nil, kerr
		}
		keptAll = append(keptAll, k)
		why = why + "; " + u.why
	} else if err != nil {
		return nil, err
	}
	return &Loaded{Model: engine.Create(self, version), Shell: FreshShell(), Damaged: &Damaged{From: "fresh", Kept: keptAll, Why: why}}, nil
}

func isoStamp(now int64) string {
	return time.UnixMilli(now).UTC().Format("2006-01-02T15:04:05.000Z")
}

func keepAside(file string, now int64, tag string) (string, error) {
	to := filepath.Join(filepath.Dir(file), "state.damaged-"+strings.NewReplacer(":", "-", ".", "-").Replace(isoStamp(now))+tag+".json")
	if err := os.Rename(file, to); err != nil {
		return "", err
	}
	t := time.UnixMilli(now)
	os.Chtimes(to, t, t) // kept now: its 30 days start here
	return to, nil
}

func read(path string, self engine.Self, version string, now int64) (*Loaded, error) {
	text, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, &unreadable{copy.Say("state.unreadable", "path", path, "why", err.Error())}
	}
	var v struct {
		V     json.RawMessage `json:"v"`
		Model json.RawMessage `json:"model"`
		Shell json.RawMessage `json:"shell"`
	}
	if !json.Valid(text) || json.Unmarshal(text, &v) != nil {
		return nil, &unreadable{copy.Say("state.not-json", "path", path)}
	}
	other := &unreadable{copy.Say("state.other-version", "path", path)}
	var shape struct {
		Self *struct {
			Name *string `json:"name"`
		} `json:"self"`
		Install *struct {
			State string `json:"state"`
		} `json:"install"`
		Items    json.RawMessage `json:"items"`
		Machines json.RawMessage `json:"machines"`
		Peers    json.RawMessage `json:"peers"`
	}
	object := func(r json.RawMessage) bool { return len(r) > 0 && (r[0] == '{' || r[0] == '[' || string(r) == "null") }
	if string(v.V) != "1" || len(v.Model) == 0 || v.Model[0] != '{' || json.Unmarshal(v.Model, &shape) != nil || shape.Self == nil || shape.Self.Name == nil || shape.Install == nil ||
		!(slices.Contains(engine.INSTALL, shape.Install.State) || shape.Install.State == "updating") || !object(shape.Items) || !(object(shape.Machines) || object(shape.Peers)) {
		return nil, other
	}
	fresh := engine.Create(engine.Self{ID: self.ID, Name: *shape.Self.Name, UID: self.UID}, version)
	model, err := engine.Migrate(v.Model, fresh)
	if err != nil {
		return nil, other
	}
	if broken := engine.CheckLoaded(model, now); len(broken) > 0 {
		var said []string
		for _, b := range broken {
			said = append(said, copy.Say("state.invariant", "n", b.N, "text", b.Text))
		}
		return nil, &unreadable{copy.Say("state.breaks", "path", path, "broken", strings.Join(said, ", "))}
	}
	shell := FreshShell()
	if len(v.Shell) > 0 && v.Shell[0] == '{' {
		var s ShellRecord
		if json.Unmarshal(v.Shell, &s) == nil {
			shell = mergeShell(shell, &s, v.Shell)
		}
	}
	// Until v4.0.0-rc.8 the shell's records were by name: each goes to its machine's id, as the model's did.
	if ids := engine.IDsOf(v.Model, self.ID); ids != nil {
		byID := func(r map[string]string) map[string]string {
			out := map[string]string{}
			for name, x := range r {
				if id, ok := ids[name]; ok {
					out[id] = x
				}
			}
			return out
		}
		shell.Addresses = byID(shell.Addresses)
		if shell.Certs != nil {
			shell.Certs = byID(shell.Certs)
		}
	}
	return &Loaded{Model: model, Shell: shell}, nil
}

// mergeShell is { ...freshShell(), ...saved }: each field the saved record has replaces the fresh one's.
func mergeShell(fresh, s *ShellRecord, raw json.RawMessage) *ShellRecord {
	var has map[string]json.RawMessage
	json.Unmarshal(raw, &has)
	out := *fresh
	if _, ok := has["addresses"]; ok && s.Addresses != nil {
		out.Addresses = s.Addresses
	}
	if _, ok := has["certs"]; ok {
		out.Certs = s.Certs
	}
	if _, ok := has["starts"]; ok && s.Starts != nil {
		out.Starts = s.Starts
	}
	out.Running, out.Boot, out.Handover, out.Instance = s.Running, s.Boot, s.Handover, s.Instance
	return &out
}
