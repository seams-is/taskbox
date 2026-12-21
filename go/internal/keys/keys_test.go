package keys

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/app"
	"github.com/seams-is/taskbox/go/internal/peer"
	"github.com/seams-is/taskbox/go/internal/peer/peertest"
	"github.com/seams-is/taskbox/go/internal/run"
)

// Making this Mac's device key against a fake sc_auth, ssh-keygen -K and ioreg (test/shell-keys.test.ts): a label
// of its own, other keys that share a label, a failed make that leaves no key in the Secure Enclave, and a Mac
// that's locked. Nothing here runs a real program.

func ok(stdout string) run.Result { c := 0; return run.Result{Code: &c, Stdout: stdout} }
func exit(code int) run.Result    { return run.Result{Code: &code} }

const uid = 501

// sessions is ioreg's root entry: a long line, then the console sessions, another user's (unlocked, with a brace in
// its name) and this user's.
func sessions(locked bool) string {
	l := ""
	if locked {
		l = `"CGSSessionScreenIsLocked"=Yes,`
	}
	return "+-o Root  <class IORegistryEntry, id 0x100000100, retain 29>\n    {\n      \"IOKitDiagnostics\" = {\"Classes\"={\"IOService\"=1}}\n" +
		`      "IOConsoleUsers" = ({"kCGSSessionUserIDKey"=502,"kCGSessionLongUserNameKey"="A } {\" B","CGSSessionScreenIsLocked"=No},{"kCGSSessionOnConsoleKey"=Yes,` + l + `"kCGSSessionUserIDKey"=501})` + "\n    }\n"
}

type identity struct {
	hash, label, key string
	hidden           bool
	pair             *peertest.Key
}

// fakeEnclave is the Secure Enclave's identities, and sc_auth, ssh-keygen -K and ioreg over them as Apple's do: -K
// writes a file per label and, asked to write over one, reads its answer from stdin; and a key made while the Mac
// is locked isn't published to the keychain, so -K never lists it, though sc_auth does.
type fakeEnclave struct {
	mu         sync.Mutex
	ids        []*identity
	locked     bool
	lockOnMake bool
	keygen     int
}

func (e *fakeEnclave) add(label string) {
	p := peertest.New(0)
	e.ids = append(e.ids, &identity{hash: peer.PointHash(p.Key()), label: label, key: p.Key(), hidden: e.locked, pair: p})
}

func (e *fakeEnclave) run(t *testing.T) run.Runner {
	return func(argv []string, o run.Options) (run.Result, error) {
		e.mu.Lock()
		defer e.mu.Unlock()
		switch {
		case argv[0] == Ioreg:
			for _, l := range strings.Split(sessions(e.locked), "\n") {
				o.OnLine(l)
			}
			return ok(""), nil
		case argv[0] == ScAuth && argv[1] == "list-ctk-identities":
			var b strings.Builder
			b.WriteString("Key Type Public Key Hash Prot Label\n")
			for _, i := range e.ids {
				b.WriteString("p-256-ne " + i.hash + " none " + i.label + " " + i.label + "\n")
			}
			return ok(b.String()), nil
		case argv[0] == ScAuth && argv[1] == "create-ctk-identity":
			if e.lockOnMake {
				e.locked = true
			}
			e.add(argv[3])
			return ok(""), nil
		case argv[0] == ScAuth && argv[1] == "delete-ctk-identity":
			at := slices.IndexFunc(e.ids, func(i *identity) bool { return i.hash == argv[3] })
			if at < 0 {
				return exit(1), nil
			}
			e.ids = slices.Delete(e.ids, at, at+1)
			return ok(""), nil
		case argv[0] == SSHKeygen && slices.Contains(argv, "-K"):
			if e.keygen != 0 {
				return exit(e.keygen), nil
			}
			answers := strings.Split(string(o.Stdin), "\n")
			for _, i := range e.ids {
				if i.hidden {
					continue
				}
				f := filepath.Join(o.Cwd, "id_ecdsa_sk_rk_"+i.label)
				if _, err := os.Stat(f); err == nil {
					if answers[0] != "y" {
						return exit(255), nil
					}
					answers = answers[1:]
				}
				os.WriteFile(f, []byte("handle\n"), 0o600)
				os.WriteFile(f+".pub", []byte(i.key+" \n"), 0o600)
			}
			return ok(""), nil
		}
		t.Fatalf("ran %s", strings.Join(argv, " "))
		return run.Result{}, nil
	}
}

// waits is a sleep that runs then and counts, and a log that keeps its lines.
type waits struct {
	slept int
	lines []string
}

func (w *waits) opts(then func()) Options {
	return Options{UID: uid, Name: "taskbox", Sleep: func(int64) {
		w.slept++
		if then != nil {
			then()
		}
	}, Log: func(l string) { w.lines = append(w.lines, l) }}
}

func keyDir(t *testing.T) string { return filepath.Join(t.TempDir(), "key") }

func read(t *testing.T, p string) string {
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestDeviceLabel(t *testing.T) {
	a := DeviceLabel("taskbox")
	if !regexp.MustCompile(`^taskbox-device-[0-9a-f]{8}$`).MatchString(a) || DeviceLabel("taskbox") == a {
		t.Fatalf("label %q", a)
	}
}

func TestMadeBesideKeysThatShareALabel(t *testing.T) {
	e := &fakeEnclave{}
	e.add("taskbox-device")
	e.add("taskbox-device")
	dir := keyDir(t)
	w := &waits{}
	key, err := EnclaveKey(e.run(t), dir, w.opts(nil))
	if err != nil {
		t.Fatal(err)
	}
	if len(e.ids) != 3 {
		t.Fatalf("%d keys", len(e.ids))
	}
	made := e.ids[2]
	if !regexp.MustCompile(`^taskbox-device-[0-9a-f]{8}$`).MatchString(made.label) || key.Key() != made.key {
		t.Fatalf("made %q, key %q", made.label, key.Key())
	}
	if got := read(t, filepath.Join(dir, "made")); got != made.hash+"\n" {
		t.Fatalf("made file %q", got)
	}
	if _, err := os.Stat(filepath.Join(dir, "device")); err != nil {
		t.Fatal(err)
	}
}

func TestAFailedMakeDeletesOnlyItsKey(t *testing.T) {
	e := &fakeEnclave{keygen: 255}
	e.add("taskbox-device")
	before := e.ids[0].hash
	dir := keyDir(t)
	_, err := EnclaveKey(e.run(t), dir, (&waits{}).opts(nil))
	if err == nil || err.Error() != "ssh-keygen couldn't read the new key (exit 255)" {
		t.Fatalf("err %v", err)
	}
	if len(e.ids) != 1 || e.ids[0].hash != before {
		t.Fatalf("ids %v", e.ids)
	}
	for _, f := range []string{"made", "device.pub"} {
		if _, err := os.Stat(filepath.Join(dir, f)); err == nil {
			t.Fatalf("%s left", f)
		}
	}
}

func TestAKeyItCantDeleteIsNamed(t *testing.T) {
	e := &fakeEnclave{keygen: 1}
	inner := e.run(t)
	r := func(argv []string, o run.Options) (run.Result, error) {
		if argv[1] == "delete-ctk-identity" {
			return exit(1), nil
		}
		return inner(argv, o)
	}
	_, err := EnclaveKey(r, keyDir(t), (&waits{}).opts(nil))
	want := "ssh-keygen couldn't read the new key (exit 1); sc_auth couldn't delete the key it made: sc_auth delete-ctk-identity -h " + e.ids[0].hash + " deletes it"
	if err == nil || err.Error() != want {
		t.Fatalf("err %v\nwant %s", err, want)
	}
}

func TestALockedMacWaitsAndSaysSoOnce(t *testing.T) {
	e := &fakeEnclave{locked: true}
	w := &waits{}
	inner := e.run(t)
	r := func(argv []string, o run.Options) (run.Result, error) {
		if len(argv) > 1 && argv[1] == "create-ctk-identity" && e.locked {
			t.Error("made while locked")
		}
		return inner(argv, o)
	}
	key, err := EnclaveKey(r, keyDir(t), w.opts(func() {
		if w.slept == 3 {
			e.locked = false
		}
	}))
	if err != nil {
		t.Fatal(err)
	}
	if w.slept != 3 || !slices.Equal(w.lines, []string{"this Mac is locked, and its key can only be made while it's unlocked: taskbox starts when it's unlocked"}) {
		t.Fatalf("slept %d, said %q", w.slept, w.lines)
	}
	if len(e.ids) != 1 || key.Key() != e.ids[0].key {
		t.Fatal("not the one key")
	}
}

func TestLockedWhileMaking(t *testing.T) {
	e := &fakeEnclave{lockOnMake: true}
	w := &waits{}
	dir := keyDir(t)
	key, err := EnclaveKey(e.run(t), dir, w.opts(func() { e.lockOnMake, e.locked = false, false }))
	if err != nil {
		t.Fatal(err)
	}
	if w.slept != 1 || len(e.ids) != 1 || e.ids[0].hidden || key.Key() != e.ids[0].key {
		t.Fatalf("slept %d, ids %d", w.slept, len(e.ids))
	}
	if got := read(t, filepath.Join(dir, "made")); got != e.ids[0].hash+"\n" {
		t.Fatalf("made %q", got)
	}
}

func TestAnUnlistedKeyIsABugNotAWait(t *testing.T) {
	e := &fakeEnclave{}
	w := &waits{}
	inner := e.run(t)
	r := func(argv []string, o run.Options) (run.Result, error) {
		if len(argv) > 1 && argv[1] == "create-ctk-identity" {
			e.add(argv[3])
			e.ids[len(e.ids)-1].hidden = true
			return ok(""), nil
		}
		return inner(argv, o)
	}
	_, err := EnclaveKey(r, keyDir(t), w.opts(nil))
	if err == nil || err.Error() != "ssh-keygen didn't list the new key" || len(e.ids) != 0 || w.slept != 0 {
		t.Fatalf("err %v, ids %d, slept %d", err, len(e.ids), w.slept)
	}
}

// signer is a device key over a fake ssh-keygen -Y sign that signs with the made key's test pair: answers says what
// each sign gives back ("good" unless it says otherwise).
type signerRun struct {
	key        peer.DeviceKey
	runs, most atomic.Int32
	lines      *waits
}

func signer(t *testing.T, answers ...any) *signerRun {
	e := &fakeEnclave{}
	w := &waits{}
	s := &signerRun{lines: w}
	var at atomic.Int32
	var mu sync.Mutex
	inner := e.run(t)
	r := func(argv []string, o run.Options) (run.Result, error) {
		if argv[0] != SSHKeygen || argv[1] != "-Y" {
			return inner(argv, o)
		}
		if len(argv) != 7 || !slices.Equal(argv[:6], []string{SSHKeygen, "-Y", "sign", "-n", peer.PeerNS, "-f"}) || !strings.HasSuffix(argv[6], "/device") {
			t.Errorf("signed with %q", argv)
		}
		if o.Env["SSH_SK_PROVIDER"] != SKProvider || o.LimitMs != 20_000 || o.MaxBytes != 8_000 {
			t.Errorf("options %+v", o)
		}
		s.runs.Add(1)
		n := at.Add(1)
		for m := s.most.Load(); n > m && !s.most.CompareAndSwap(m, n); m = s.most.Load() {
		}
		time.Sleep(2 * time.Millisecond) // a sign that takes a while: others asked meanwhile would overlap it
		at.Add(-1)
		mu.Lock()
		var a any = "good"
		if len(answers) > 0 {
			a, answers = answers[0], answers[1:]
		}
		mu.Unlock()
		pair := e.ids[0].pair
		switch a := a.(type) {
		case run.Result:
			return a, nil
		case string:
			switch a {
			case "garbled":
				return ok("-----BEGIN SSH SIGNATURE-----\n"), nil
			case "bad":
				return ok(pair.SignBytes([]byte("another message"), peer.PeerNS)), nil
			}
		}
		return ok(pair.SignBytes(o.Stdin, peer.PeerNS)), nil
	}
	key, err := EnclaveKey(r, keyDir(t), w.opts(nil))
	if err != nil {
		t.Fatal(err)
	}
	s.key = key
	return s
}

func TestSignsRunOneAtATime(t *testing.T) {
	s := signer(t)
	var wg sync.WaitGroup
	sigs := make([]string, 6)
	for i := range sigs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sig, err := s.key.Sign(`{"n":`+string(rune('0'+i))+`}`, "")
			if err != nil {
				t.Error(err)
			}
			sigs[i] = sig
		}()
	}
	wg.Wait()
	if s.most.Load() != 1 {
		t.Fatalf("%d signs at once", s.most.Load())
	}
	for i, sig := range sigs {
		if !peer.Verify(s.key.Key(), `{"n":`+string(rune('0'+i))+`}`, sig) {
			t.Fatalf("sig %d doesn't check", i)
		}
	}
}

func TestABadSignatureIsSignedAgain(t *testing.T) {
	s := signer(t, "bad")
	sig, err := s.key.Sign("hello", "")
	if err != nil || !peer.Verify(s.key.Key(), "hello", sig) || s.runs.Load() != 2 {
		t.Fatalf("err %v, runs %d", err, s.runs.Load())
	}
	if want := []string{"this Mac's key didn't sign (ssh-keygen exit 0, but the signature didn't check: flags 0, counter 1), so it signed again"}; !slices.Equal(s.lines.lines, want) {
		t.Fatalf("said %q", s.lines.lines)
	}
}

func TestAnExit255IsSignedAgain(t *testing.T) {
	c := 255
	s := signer(t, run.Result{Code: &c, Stderr: "Signing data on standard input\nSign failed with error: busy\nSigning (stdin) failed: invalid format\n"})
	sig, err := s.key.Sign("hi", "")
	if err != nil || !peer.Verify(s.key.Key(), "hi", sig) {
		t.Fatal(err)
	}
	if want := []string{"this Mac's key didn't sign (ssh-keygen exit 255: Sign failed with error: busy / Signing (stdin) failed: invalid format), so it signed again"}; !slices.Equal(s.lines.lines, want) {
		t.Fatalf("said %q", s.lines.lines)
	}
}

func TestTwoFailuresAreABug(t *testing.T) {
	s := signer(t, "bad", "garbled")
	_, err := s.key.Sign("x", "")
	if err == nil || !strings.Contains(err.Error(), "this Mac's key didn't sign (ssh-keygen exit 0, but its 30 characters weren't a signature): a bug to report") {
		t.Fatalf("err %v", err)
	}
	if sig, err := s.key.Sign("y", ""); err != nil || !peer.Verify(s.key.Key(), "y", sig) {
		t.Fatal("the next sign didn't go")
	}
}

func TestATimedOutSignIsntTriedAgain(t *testing.T) {
	s := signer(t, run.Result{TimedOut: true})
	_, err := s.key.Sign("x", "")
	if err == nil || !strings.Contains(err.Error(), "this Mac's key didn't sign (ssh-keygen gave no signature within 20 s)") || s.runs.Load() != 1 {
		t.Fatalf("err %v, runs %d", err, s.runs.Load())
	}
}

// The person key.

const appPath = "/Applications/Taskbox.app"

func TestPersonKeyIsTheAppsLine(t *testing.T) {
	key := peertest.New(1).Key()
	type ask struct {
		argv []string
		env  map[string]string
	}
	var asked []ask
	answer := func(r run.Result, err error) run.Runner {
		return func(argv []string, o run.Options) (run.Result, error) {
			asked = append(asked, ask{argv, o.Env})
			return r, err
		}
	}
	if got := AppPersonKey(answer(ok(key+"\n"), nil), appPath, "/Users/a", app.StandIn, nil); got == nil || *got != (PersonAnswer{Key: key}) {
		t.Fatalf("got %+v", got)
	}
	if a := asked[0]; !slices.Equal(a.argv, []string{appPath + "/Contents/MacOS/Taskbox", PersonArg}) || len(a.env) != 1 || a.env["HOME"] != "/Users/a" {
		t.Fatalf("asked %+v", a)
	}
	if got := AppPersonKey(answer(ok("changed "+key+"\n"), nil), appPath, "/Users/a", app.StandIn, nil); got == nil || *got != (PersonAnswer{Key: key, Changed: true}) {
		t.Fatalf("got %+v", got)
	}
	for _, r := range []run.Result{exit(1), ok("ssh-ed25519 AAAA"), ok("changed"), ok("")} {
		if got := AppPersonKey(answer(r, nil), appPath, "/Users/a", app.StandIn, nil); got != nil {
			t.Fatalf("%+v gave %+v", r, got)
		}
	}
	if got := AppPersonKey(answer(run.Result{}, os.ErrNotExist), appPath, "/Users/a", app.StandIn, nil); got != nil {
		t.Fatal("a run that failed gave a key")
	}
}

func TestPersonKeyHandoverLine(t *testing.T) {
	key, old := peertest.New(1).Key(), peertest.New(1).Key()
	sig := "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n"
	b64 := base64.StdEncoding.EncodeToString
	answer := func(stdout string) *PersonAnswer {
		return AppPersonKey(func([]string, run.Options) (run.Result, error) { return ok(stdout), nil }, appPath, "/Users/a", app.StandIn, nil)
	}
	handover := func(a *PersonAnswer) *agent.Handover { return agent.HandoverOf(a.HandoverLine) }
	if a := answer(key + "\nhandover " + old + " " + b64([]byte(sig)) + "\n"); a.Key != key || *handover(a) != (agent.Handover{State: "made", Old: old, Sig: sig}) {
		t.Fatalf("got %+v", a)
	}
	if a := answer(key + "\nhandover-due\n"); a.Key != key || *handover(a) != (agent.Handover{State: "due"}) {
		t.Fatalf("got %+v", a)
	}
	if a := answer("changed " + key + "\nhandover-lost\n"); !a.Changed || *handover(a) != (agent.Handover{State: "lost"}) {
		t.Fatalf("got %+v", a)
	}
	// A statement that can't be read can't be sent: lost, never trusted.
	for _, bad := range []string{"handover " + old, "handover ssh-ed25519 AAAA " + b64([]byte(sig)), "handover " + old + " " + b64([]byte("not a signature"))} {
		if h := handover(answer(key + "\n" + bad + "\n")); h == nil || *h != (agent.Handover{State: "lost"}) {
			t.Fatalf("%q gave %+v", bad, h)
		}
	}
	if a := answer(key + "\nsomething else\n"); a.Key != key || handover(a) != nil {
		t.Fatalf("got %+v", a)
	}
}

// codesign as Apple's: exit 0 for an app that meets the requirement, 3 (and its words) for one that doesn't.
func codesignMac(signed bool, key string) (run.Runner, *[][]string) {
	asked := &[][]string{}
	return func(argv []string, o run.Options) (run.Result, error) {
		*asked = append(*asked, argv)
		if argv[0] == app.Codesign {
			if signed {
				return ok(""), nil
			}
			r := exit(3)
			r.Stderr = appPath + ": valid on disk\n" + appPath + ": does not satisfy its designated Requirement\n"
			return r, nil
		}
		return ok(key + "\n"), nil
	}, asked
}

func TestAReleaseRunsOnlyASignedApp(t *testing.T) {
	key := peertest.New(1).Key()
	r, asked := codesignMac(true, key)
	if got := AppPersonKey(r, appPath, "/Users/a", app.Release, nil); got == nil || got.Key != key {
		t.Fatalf("got %+v", got)
	}
	want := [][]string{{app.Codesign, "--verify", "--strict", "-R", "=" + app.ReleaseRequirement, appPath}, {appPath + "/Contents/MacOS/Taskbox", PersonArg}}
	if !slices.EqualFunc(*asked, want, slices.Equal) {
		t.Fatalf("asked %q", *asked)
	}
}

func TestAnUnsignedAppIsNeverRun(t *testing.T) {
	key := peertest.New(1).Key()
	r, asked := codesignMac(false, key)
	var logs []string
	if got := AppPersonKey(r, appPath, "/Users/a", app.Release, func(l string) { logs = append(logs, l) }); got != nil || len(*asked) != 1 {
		t.Fatalf("got %+v, asked %q", got, *asked)
	}
	want := appPath + " isn't Taskbox as its developer signed it (" + appPath + ": does not satisfy its designated Requirement), so taskbox doesn't take this Mac's approval key from it. Install taskbox again from its pkg"
	if !slices.Equal(logs, []string{want}) {
		t.Fatalf("logs %q", logs)
	}
	// No app at all (an engine outside one), or codesign that can't run: no key either.
	if AppPersonKey(r, "", "/Users/a", app.Release, nil) != nil {
		t.Fatal("no app gave a key")
	}
	broken := func([]string, run.Options) (run.Result, error) { return run.Result{}, os.ErrNotExist }
	if AppPersonKey(broken, appPath, "/Users/a", app.Release, nil) != nil {
		t.Fatal("a broken codesign gave a key")
	}
}

func TestTheStandInRunsNoCodesign(t *testing.T) {
	key := peertest.New(1).Key()
	r, asked := codesignMac(false, key)
	if got := AppPersonKey(r, appPath, "/Users/a", app.StandIn, nil); got == nil || got.Key != key {
		t.Fatalf("got %+v", got)
	}
	for _, a := range *asked {
		if a[0] == app.Codesign {
			t.Fatal("ran codesign")
		}
	}
}

func TestPersonReaderReadsAtMostOnceAMinute(t *testing.T) {
	var now atomic.Int64
	var reads atomic.Int32
	gate := make(chan struct{})
	r := NewPersonReader(func() *PersonAnswer {
		reads.Add(1)
		<-gate
		return &PersonAnswer{Key: "k", Changed: true}
	}, now.Load, 0)
	// release lets a read that started go, and waits for it.
	release := func(done <-chan struct{}) {
		select {
		case <-done:
		default:
			gate <- struct{}{}
			<-done
		}
	}
	first := r.Again(true)
	second := r.Again(true) // one read at a time
	if first != second {
		t.Fatal("two reads at once")
	}
	release(first)
	if reads.Load() != 1 || *r.Now() != (PersonAnswer{Key: "k", Changed: true}) {
		t.Fatalf("reads %d, now %+v", reads.Load(), r.Now())
	}
	// A turn every 5 s for ten minutes, the key changed all along: ten reads, not 120.
	for range 120 {
		now.Add(5_000)
		release(r.Again(false))
	}
	if want := int32(1 + 120*5_000/PersonEveryMs); reads.Load() != want {
		t.Fatalf("reads %d, want %d", reads.Load(), want)
	}
	release(r.Again(true))
	if want := int32(2 + 120*5_000/PersonEveryMs); reads.Load() != want {
		t.Fatalf("reads %d, want %d", reads.Load(), want)
	}
}

func TestPersonFailing(t *testing.T) {
	var reads atomic.Int32
	answer := &PersonAnswer{Key: "k", Changed: true}
	r := NewPersonReader(func() *PersonAnswer { reads.Add(1); return answer }, func() int64 { return 0 }, 0)
	if got := PersonFailing(r, false); len(got) != 0 || reads.Load() != 0 {
		t.Fatalf("nothing read yet: %q, %d reads", got, reads.Load())
	}
	<-r.Again(true)
	if got := PersonFailing(r, true); !slices.Equal(got, []string{"person-key", "person-handover"}) {
		t.Fatalf("got %q", got)
	}
	<-r.Again(false)
	if reads.Load() != 1 {
		t.Fatalf("read again within the minute: %d", reads.Load())
	}
}
