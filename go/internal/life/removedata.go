// Package life is the install's own effects (lifecycle.ts): Remove and its data (remove-data.ts), the restart onto an
// updated app (update/restart.ts), the agent's registration (launchagent.ts) and where a release may run
// (placement.ts).
package life

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
)

// Remove's data: the Tart VMs and images taskbox pulled or made, which Remove everything deletes and Remove taskbox,
// keep my data lists. Only what is provably taskbox's counts: an image of one of the repositories versions.json pins
// (by this release's digest, or an older release's tag or digest), or a VM named by taskbox's own scheme, now or in an
// older version. Everything else in ~/.tart is the person's and is never touched.

// ownVM is a job or warm VM's name (work/guard.ts OWN_VM).
var ownVM = regexp.MustCompile(`^tb-[A-Za-z0-9._-]{1,64}$`)

// olderVMs are the names older versions used: v3's job VMs and tool bases, and v2's job VMs.
var olderVMs = []*regexp.Regexp{
	regexp.MustCompile(`^job-j_[0-9abcdefghjkmnpqrstvwxyz]{8}$`),
	regexp.MustCompile(`^base-(macos|linux)-[0-9a-f]{12}-[0-9a-f]{12}$`),
	regexp.MustCompile(`^job-[0-9a-z]{1,12}-[0-9a-f]{6}$`),
}

// TaskboxVM is whether name is a VM taskbox made, now or in an older version.
func TaskboxVM(name string) bool {
	if ownVM.MatchString(name) {
		return true
	}
	for _, r := range olderVMs {
		if r.MatchString(name) {
			return true
		}
	}
	return false
}

// Entry is one VM or image. Bytes is nil when it can't be read; Why is set on one of ours Tart didn't delete.
type Entry struct {
	Name  string `json:"name"`
	Path  string `json:"path"`
	Bytes *int64 `json:"bytes,omitempty"`
	Why   string `json:"why,omitempty"`
}

// Plan is what Remove would delete and what stays. Unread: Tart's list couldn't be read, so nothing is taskbox's to delete.
type Plan struct {
	Ours    []Entry  `json:"ours"`
	NotOurs []Entry  `json:"notOurs"`
	Running []string `json:"running"`
	Unread  string   `json:"unread,omitempty"`
}

// Report is what Remove did (written for the app's --remove to list).
type Report struct {
	Plan
	Everything bool    `json:"everything"`
	Deleted    []Entry `json:"deleted"`
	Left       []Entry `json:"left"`
	Freed      *int64  `json:"freed,omitempty"`
}

// VM is one line of Tart's list.
type VM struct {
	Name    string
	Running bool
}

// Out is how a Tart command ended.
type Out struct {
	Ok     bool
	Stderr string
}

// Tart is the part of Tart that Remove uses; tart.go moves in part 3. List's error is a list that couldn't be read.
type Tart interface {
	List() ([]VM, error)
	Stop(name string) error
	Delete(name string) (Out, error)
}

// DataDeps is what Remove's data step reads and does.
type DataDeps struct {
	Tart     Tart
	TartHome string               // ~/.tart
	Free     func() (int64, bool) // free bytes where Tart keeps its files; nil: read from the disk
	Wait     func(ms int64)       // the clock's sleep
}

// PathOf is where Tart keeps one: a VM in vms/NAME; an image in cache/OCIs/HOST/PATH/REFERENCE (a tag, or sha256:DIGEST).
func PathOf(tartHome, name string) string {
	if at := strings.Index(name, "@"); at > 0 {
		return filepath.Join(tartHome, "cache", "OCIs", name[:at], name[at+1:])
	}
	colon := strings.LastIndex(name, ":")
	if strings.Contains(name, "/") && colon > strings.LastIndex(name, "/") {
		return filepath.Join(tartHome, "cache", "OCIs", name[:colon], name[colon+1:])
	}
	return filepath.Join(tartHome, "vms", name)
}

// SizeOf is the blocks a path holds, never following a link; false when it can't be read. A clone shares blocks with
// its image (APFS), so the space freed is read from the disk afterwards, not added up from these.
func SizeOf(path string) (int64, bool) {
	var st syscall.Stat_t
	if syscall.Lstat(path, &st) != nil {
		return 0, false
	}
	n := st.Blocks * 512
	if st.Mode&syscall.S_IFMT != syscall.S_IFDIR {
		return n, true
	}
	files, err := os.ReadDir(path)
	if err != nil {
		return 0, false
	}
	for _, f := range files {
		s, _ := SizeOf(filepath.Join(path, f.Name()))
		n += s
	}
	return n, true
}

// Classify splits what Tart lists into taskbox's and the rest. An image is by its repository: each of taskbox's, by
// tag or digest, the old ones from before v4.0.0-rc.6 (pulled as :latest) included, is taskbox's.
func Classify(vms []VM, tartHome string) Plan {
	p := Plan{Ours: []Entry{}, NotOurs: []Entry{}, Running: []string{}}
	for _, v := range vms {
		if strings.Contains(v.Name, "..") {
			continue
		}
		e := Entry{Name: v.Name, Path: PathOf(tartHome, v.Name)}
		if b, ok := SizeOf(e.Path); ok {
			e.Bytes = &b
		}
		if OwnImage(v.Name) || (!strings.Contains(v.Name, "/") && TaskboxVM(v.Name)) {
			p.Ours = append(p.Ours, e)
			if v.Running {
				p.Running = append(p.Running, v.Name)
			}
		} else {
			p.NotOurs = append(p.NotOurs, e)
		}
	}
	return p
}

// PlanOf is what Remove would do, or why Tart's list couldn't be read.
func PlanOf(d DataDeps) Plan {
	list, err := d.Tart.List()
	if err != nil {
		return Plan{Ours: []Entry{}, NotOurs: []Entry{}, Running: []string{}, Unread: copy.Say("remove.data-unread")}
	}
	return Classify(list, d.TartHome)
}

// Total is the bytes a list of entries holds.
func Total(es []Entry) int64 {
	var n int64
	for _, e := range es {
		if e.Bytes != nil {
			n += *e.Bytes
		}
	}
	return n
}

func freeBytes(dir string) (int64, bool) {
	var s syscall.Statfs_t
	if syscall.Statfs(dir, &s) != nil {
		return 0, false
	}
	return int64(s.Bavail) * int64(s.Bsize), true
}

// SizeText is a size as the words say it: "300 MB", "2 GB", "1.5 GB" (limits.ts sizeText).
func SizeText(bytes int64) string {
	const mb, gb = 1 << 20, 1 << 30
	if bytes < gb {
		return copy.Say("unit.mb", "n", max(1, jsRound(float64(bytes)/mb)))
	}
	return copy.Say("unit.gb", "n", float64(jsRound(float64(bytes)/gb*10))/10)
}

// jsRound is Math.round: halves go up.
func jsRound(f float64) int64 {
	n := int64(f)
	if f-float64(n) >= 0.5 {
		n++
	}
	return n
}

func has(list []VM, name string) bool {
	for _, v := range list {
		if v.Name == name {
			return true
		}
	}
	return false
}

// RemoveData is Remove everything: each of taskbox's VMs and images, stopped if it runs, then deleted, saying each
// step. What Tart still lists afterwards is left, with why. Keep my data (everything false): the same list, deleted
// from nothing.
func RemoveData(d DataDeps, everything bool, step func(text string)) Report {
	p := PlanOf(d)
	r := Report{Plan: p, Everything: everything, Deleted: []Entry{}, Left: []Entry{}}
	if !everything || len(p.Ours) == 0 {
		return r
	}
	free := d.Free
	if free == nil {
		free = func() (int64, bool) { return freeBytes(d.TartHome) }
	}
	before, haveBefore := free()
	why := map[string]string{}
	for i, e := range p.Ours {
		size := "?"
		if e.Bytes != nil && *e.Bytes != 0 {
			size = SizeText(*e.Bytes)
		}
		step(copy.Say("remove.data-step", "n", i+1, "of", len(p.Ours), "size", size))
		if contains(p.Running, e.Name) {
			_ = d.Tart.Stop(e.Name)
		}
		out, err := d.Tart.Delete(e.Name)
		if err != nil {
			out = Out{Stderr: err.Error()}
		}
		if !out.Ok {
			w := js.Slice(js.Trim(out.Stderr), 200)
			if w == "" {
				w = copy.Say("remove.data-tart-failed")
			}
			why[e.Name] = w
		}
	}
	// A warm VM stopping as Remove began can refuse its delete once: one more pass, after a moment.
	listed := func(fallback []Entry) func(string) bool {
		list, err := d.Tart.List()
		if err != nil {
			return func(n string) bool {
				for _, e := range fallback {
					if e.Name == n {
						return true
					}
				}
				return false
			}
		}
		return func(n string) bool { return has(list, n) }
	}
	still := listed(p.Ours)
	var again []Entry
	for _, e := range p.Ours {
		if still(e.Name) {
			again = append(again, e)
		}
	}
	if len(again) > 0 {
		d.Wait(5_000)
		for _, e := range again {
			_ = d.Tart.Stop(e.Name)
			_, _ = d.Tart.Delete(e.Name)
		}
		still = listed(again)
	}
	for _, e := range p.Ours {
		if still(e.Name) {
			w, ok := why[e.Name]
			if !ok {
				w = copy.Say("remove.data-tart-failed")
			}
			e.Why = w
			r.Left = append(r.Left, e)
		} else {
			r.Deleted = append(r.Deleted, e)
		}
	}
	var freed int64
	if after, ok := free(); haveBefore && ok {
		freed = max(0, after-before)
	} else {
		freed = Total(r.Deleted)
	}
	r.Freed = &freed
	return r
}

func contains(l []string, s string) bool {
	for _, x := range l {
		if x == s {
			return true
		}
	}
	return false
}
