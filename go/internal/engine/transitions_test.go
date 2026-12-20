package engine

import (
	"slices"
	"strings"
	"testing"
)

// The rows that matter most, pinned in Go too, on a box driven as test/engine-kit.ts drives one. Every other
// transition test is replayed from TypeScript (equal_test.go).

const (
	t0     = int64(1796374800000) // 4 Dec 2026 09:00 UTC
	second = int64(1000)
	minute = 60 * second
)

type box struct {
	t   *testing.T
	m   *Model
	now int64
}

func (b *box) me() *By { return &By{Machine: b.m.Self.ID, At: b.now, Person: true} }

func (b *box) send(e Event) Result {
	b.t.Helper()
	r := Step(b.m, &e, b.now)
	b.m = r.Model
	return r
}

func (b *box) ok(e Event, rows ...string) Result {
	b.t.Helper()
	r := b.send(e)
	if r.Refused != nil {
		b.t.Fatalf("%s refused: %s", e.Type, r.Refused.Why)
	}
	for _, id := range rows {
		if !slices.ContainsFunc(r.Fired, func(f string) bool { return f == id || strings.HasPrefix(f, id+"(") }) {
			b.t.Fatalf("%s fired %v, not %s", e.Type, r.Fired, id)
		}
	}
	return r
}

func (b *box) no(e Event, why string) Result {
	b.t.Helper()
	was := b.m
	r := b.send(e)
	if r.Refused == nil || !strings.Contains(r.Refused.Why, why) {
		b.t.Fatalf("%s: want refused with %q, got %+v", e.Type, why, r.Refused)
	}
	if r.Model != was {
		b.t.Fatalf("%s: a refusal changed the model", e.Type)
	}
	return r
}

func (b *box) tick(dt int64, rows ...string) Result {
	b.t.Helper()
	b.now += dt
	return b.ok(Event{Type: "tick"}, rows...)
}

func installedBox(t *testing.T) *box {
	b := &box{t: t, m: Create(Self{ID: MachineID("key-box-1"), Name: "the-box", UID: 501}, "4.0.0"), now: t0}
	b.ok(Event{Type: "pkg-installed", Version: "4.0.0", Macos: 26})
	b.ok(Event{Type: "set-offers", By: b.me(), Offers: &Offers{Vm: true, Host: true, Github: true}})
	b.ok(Event{Type: "account-read", Account: &Account{UID: 501, GUID: "11111111-2222-3333-4444-555555555555", Name: "builder"}})
	b.ok(Event{Type: "set-whole-mac", By: b.me(), Account: &Account{UID: 502, GUID: "66666666-7777-8888-9999-AAAAAAAAAAAA", Name: "studio"}})
	for _, s := range SETUP_STEPS[1:] {
		b.ok(Event{Type: "setup-step", Step: s, State: "done"})
	}
	for _, n := range NEEDS {
		b.ok(Event{Type: "requirement", Need: n, State: "done"})
	}
	b.ok(Event{Type: "facts", Facts: &FactsPatch{RamGB: ptr(64.0)}})
	if b.m.Install.State != "installed" {
		t.Fatalf("setup ended %s", b.m.Install.State)
	}
	return b
}

// submit sends a job: it starts in the same step when it can (W6 runs in the tick rounds every step ends with).
func (b *box) submit(id string, rows ...string) Result {
	b.t.Helper()
	return b.ok(Event{Type: "submit", By: b.me(), Item: &ItemSpec{ID: id, Kind: "linux", Shape: "job", MemoryGB: 8}}, append([]string{"W2"}, rows...)...)
}

func TestAJobRunsToDone(t *testing.T) {
	b := installedBox(t)
	r := b.submit("job-1", "W6")
	if r.Effects[0].Do != "start-item" || b.m.Items.At("job-1").VM != "tb-job-1" {
		t.Fatalf("W6 asked %+v", r.Effects)
	}
	b.ok(Event{Type: "item-up", ID: "job-1"}, "W8")
	b.ok(Event{Type: "item-finished", ID: "job-1", Result: "exit 0"}, "W10")
	b.ok(Event{Type: "cleaned-up", ID: "job-1"}, "W11")
	if it := b.m.Items.At("job-1"); it.State != "done" || it.Reason != "exit 0" || !it.Ran {
		t.Fatalf("ended %+v", it)
	}
	// The same id again is the same item (a retried submit), and it doesn't run again.
	b.ok(Event{Type: "submit", By: b.me(), Item: &ItemSpec{ID: "job-1", Kind: "linux", Shape: "job", MemoryGB: 8}}, "W2.x")
	b.tick(0)
	if b.m.Items.At("job-1").State != "done" {
		t.Fatal("a finished job ran again")
	}
}

func TestWaitingCancelledAndStartFailed(t *testing.T) {
	b := installedBox(t)
	b.ok(Event{Type: "pause", By: b.me()}, "A1")
	b.submit("a")
	b.ok(Event{Type: "cancel", By: b.me(), ID: "a"}, "W7")
	if b.m.Items.At("a").State != "cancelled" {
		t.Fatal("not cancelled")
	}
	b.ok(Event{Type: "resume", By: b.me(), Generation: ptr(b.m.Admission.Generation)}, "A4")
	b.submit("b", "W6")
	b.ok(Event{Type: "item-start-failed", ID: "b", Reason: "vm", Why: ptr("no image")}, "W9")
	b.ok(Event{Type: "cleaned-up", ID: "b"}, "W12")
	if it := b.m.Items.At("b"); it.State != "failed" || it.Reason != "no image" {
		t.Fatalf("ended %+v", it)
	}
}

func TestSilenceIsNeverSuccess(t *testing.T) {
	b := installedBox(t)
	b.submit("quiet", "W6")
	b.tick(START_MS+1, "W9")
	if e := b.m.Items.At("quiet").Ending; e == nil || e.To != "failed" || e.Reason != "prestart" {
		t.Fatalf("ending %+v", e)
	}
	// Cleanup that never answers is force-stopped at its own deadline.
	r := b.tick(ENDING_MS+1, "W12")
	if !slices.ContainsFunc(r.Effects, func(e Effect) bool { return e.Do == "force-stop" }) {
		t.Fatalf("no force-stop in %+v", r.Effects)
	}
}

func TestAPausedMacStartsNothing(t *testing.T) {
	b := installedBox(t)
	b.ok(Event{Type: "pause", By: b.me()}, "A1")
	b.submit("held")
	b.tick(minute)
	if b.m.Items.At("held").State != "waiting" {
		t.Fatal("a paused Mac started work")
	}
	b.ok(Event{Type: "resume", By: b.me(), Generation: ptr(b.m.Admission.Generation)}, "A4", "W6")
}

func TestOnlyAPairedMacMaySend(t *testing.T) {
	b := installedBox(t)
	peer := MachineID("key-b-1")
	r := b.no(Event{Type: "submit", By: &By{Machine: peer, Key: "key-b-1", At: b.now, Person: true}, Item: &ItemSpec{ID: "x", Kind: "linux", Shape: "job", MemoryGB: 8}}, "")
	if r.Refused.Code != "not-paired" {
		t.Fatalf("code %q", r.Refused.Code)
	}
	b.ok(Event{Type: "pair", By: b.me(), Peer: peer, Name: "mac-b", Code: "123456", Key: "key-b-1"}, "P1")
	b.ok(Event{Type: "confirm-code", By: b.me(), Peer: peer, Code: "654321"}, "P3")
	b.ok(Event{Type: "pair", By: b.me(), Peer: peer, Name: "mac-b", Code: "123456", Key: "key-b-1"}, "P1")
	b.ok(Event{Type: "confirm-code", By: b.me(), Peer: peer, Code: "123456"}, "P2")
	b.ok(Event{Type: "submit", By: &By{Machine: peer, Key: "key-b-1", At: b.now, Person: true}, Item: &ItemSpec{ID: "x", Kind: "linux", Shape: "job", MemoryGB: 8}}, "W2")
	// Another key under the same id is refused; a signature too old is refused.
	if r := b.no(Event{Type: "cancel", By: &By{Machine: peer, Key: "key-b-2", At: b.now}, ID: "x"}, ""); r.Refused.Code != "untrusted-key" {
		t.Fatalf("code %q", r.Refused.Code)
	}
	if r := b.no(Event{Type: "cancel", By: &By{Machine: peer, Key: "key-b-1", At: b.now - SKEW_MS - 1}, ID: "x"}, ""); r.Refused.Code != "clock" {
		t.Fatalf("code %q", r.Refused.Code)
	}
	b.ok(Event{Type: "unpair", By: b.me(), Peer: peer}, "P4")
}

func TestAServiceLivesItsTime(t *testing.T) {
	b := installedBox(t)
	b.ok(Event{Type: "serve", By: b.me(), Service: &ServiceSpec{ID: "web", Port: 8000, MemoryGB: 2, ForMs: float64(60 * minute), Exit: "cloudflare-quick"}}, "SV1")
	b.no(Event{Type: "service-live", ID: "web", URL: "http://not https"}, "")
	b.ok(Event{Type: "service-live", ID: "web", URL: "https://web.example.test"}, "SV2")
	until := b.m.Services.At("web").Until
	for b.now < until-SERVICE_CHECK_MS {
		b.now += SERVICE_CHECK_MS / 2
		b.ok(Event{Type: "service-check", ID: "web", OK: true}, "SV3")
	}
	b.now = until
	b.tick(0, "SV6")
	b.ok(Event{Type: "service-closed", ID: "web"}, "SV11")
	if s := b.m.Services.At("web"); s.State != "closed" {
		t.Fatalf("ended %+v", s)
	}
}

func TestTheTablesKeepInvariant8(t *testing.T) {
	if p := CheckTables(); len(p) > 0 {
		t.Fatal(p)
	}
}
