package github

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
)

// The hub, the App's client and parsers, and the App's record and key, against a fake GitHub and a fake keychain
// (test/github-jobs.test.ts, github-app.test.ts, github-key.test.ts). Nothing here reaches the network or a keychain.

const (
	appID = 4242
	org   = "acme"
	slug  = "acme-box-runners-0a1b"
)

var (
	rsaOnce sync.Once
	rsaPriv *rsa.PrivateKey
	rsaPEM  string
)

func testKey(t *testing.T) (*rsa.PrivateKey, string) {
	rsaOnce.Do(func() {
		k, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatal(err)
		}
		rsaPriv = k
		rsaPEM = string(pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(k)}))
	})
	return rsaPriv, rsaPEM
}

// memoryKey is the App's key in memory; refuse makes every call fail, as a locked keychain does.
type memoryKey struct {
	pem     string
	has     bool
	refuse  string
	noWrite bool
	reads   int
}

func (k *memoryKey) Read() (string, bool, error) {
	k.reads++
	if k.refuse != "" {
		return "", false, errors.New(k.refuse)
	}
	return k.pem, k.has, nil
}

func (k *memoryKey) Write(p string) error {
	if k.refuse != "" {
		return errors.New(k.refuse)
	}
	if k.noWrite {
		return errors.New("refused")
	}
	k.pem, k.has = p, true
	return nil
}

func (k *memoryKey) Forget() error {
	if k.refuse != "" {
		return errors.New(k.refuse)
	}
	k.pem, k.has = "", false
	return nil
}

// jwtOK checks an App JWT against the test key.
func jwtOK(t *testing.T, auth string) bool {
	priv, _ := testKey(t)
	parts := strings.Split(strings.TrimPrefix(auth, "Bearer "), ".")
	if len(parts) != 3 {
		return false
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return false
	}
	h := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if rsa.VerifyPKCS1v15(&priv.PublicKey, crypto.SHA256, h[:], sig) != nil {
		return false
	}
	b, _ := base64.RawURLEncoding.DecodeString(parts[1])
	var body struct{ Iss string }
	return json.Unmarshal(b, &body) == nil && body.Iss == strconv.Itoa(appID)
}

type call struct {
	method, path string
	body         any
	raw          string // the body as sent
}

type group struct {
	ID                       int64  `json:"id"`
	Name                     string `json:"name"`
	Default                  bool   `json:"default"`
	AllowsPublicRepositories bool   `json:"allows_public_repositories"`
}

// fakeGithub is api.github.com for one App installed once on org.
type fakeGithub struct {
	t          *testing.T
	mu         sync.Mutex
	calls      []call
	refuseKey  bool
	nextRunner int64
	runners    map[int64]bool
	groups     []group
	free       bool // GitHub Free: no runner groups beyond Default
	offline    bool // GitHub sees the runners offline
	unreached  bool
}

func newGithub(t *testing.T) *fakeGithub {
	return &fakeGithub{t: t, nextRunner: 100, runners: map[int64]bool{}, groups: []group{{1, "Default", true, false}}}
}

func answer(status int, v any) (Response, error) {
	b, _ := json.Marshal(v)
	return Response{Status: status, Body: b}, nil
}

var runnerRe = regexp.MustCompile(`^/orgs/acme/actions/runners/(\d+)$`)

func (g *fakeGithub) fetch(q Request) (Response, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.unreached {
		return Response{}, errors.New("unreached")
	}
	if !strings.HasPrefix(q.URL, API) || q.Follow || q.TimeoutMs != CallLimitMs || q.Headers["X-GitHub-Api-Version"] != "2022-11-28" || q.Headers["Accept"] != "application/vnd.github+json" || q.Headers["User-Agent"] != "taskbox" {
		g.t.Errorf("asked %+v", q)
	}
	path, _, _ := strings.Cut(strings.TrimPrefix(q.URL, API), "?")
	var body any
	if q.Body != nil {
		if q.Headers["Content-Type"] != "application/json" {
			g.t.Errorf("a body without its type: %+v", q)
		}
		json.Unmarshal(q.Body, &body)
	}
	g.calls = append(g.calls, call{q.Method, path, body, string(q.Body)})
	auth := q.Headers["Authorization"]
	switch {
	case path == "/app/installations":
		if g.refuseKey || !jwtOK(g.t, auth) {
			return answer(401, map[string]any{"message": "Bad credentials"})
		}
		return answer(200, []any{map[string]any{"id": 9, "account": map[string]any{"login": org, "type": "Organization"}, "target_type": "Organization", "repository_selection": "selected", "permissions": Permissions}})
	case path == "/app/installations/9/access_tokens":
		if !jwtOK(g.t, auth) {
			return answer(401, map[string]any{})
		}
		return answer(201, map[string]any{"token": "ghs_installation", "expires_at": "2030-01-01T00:00:00.000Z"})
	case auth != "Bearer ghs_installation":
		return answer(401, map[string]any{})
	case path == "/orgs/acme/actions/runners/generate-jitconfig":
		id := g.nextRunner
		g.nextRunner++
		g.runners[id] = true
		return answer(201, map[string]any{"runner": map[string]any{"id": id}, "encoded_jit_config": fmt.Sprintf("JIT-%d", id)})
	case path == "/orgs/acme/actions/runner-groups" && q.Method == "GET":
		return answer(200, map[string]any{"runner_groups": g.groups})
	case path == "/orgs/acme/actions/runner-groups" && q.Method == "POST":
		b := body.(map[string]any)
		if g.free {
			return answer(403, map[string]any{"message": "Upgrade"})
		}
		n := group{7, b["name"].(string), false, b["allows_public_repositories"].(bool)}
		g.groups = append(g.groups, n)
		return answer(201, n)
	}
	if m := runnerRe.FindStringSubmatch(path); m != nil {
		id, _ := strconv.ParseInt(m[1], 10, 64)
		switch q.Method {
		case "DELETE":
			if g.runners[id] {
				delete(g.runners, id)
				return Response{Status: 204}, nil
			}
			return Response{Status: 404}, nil
		case "GET":
			if !g.runners[id] {
				return answer(404, map[string]any{})
			}
			status := "online"
			if g.offline {
				status = "offline"
			}
			return answer(200, map[string]any{"id": id, "status": status, "busy": true})
		}
	}
	return answer(404, map[string]any{})
}

func (g *fakeGithub) jits() []call {
	g.mu.Lock()
	defer g.mu.Unlock()
	var out []call
	for _, c := range g.calls {
		if strings.HasSuffix(c.path, "generate-jitconfig") {
			out = append(out, c)
		}
	}
	return out
}

type box struct {
	gh   *fakeGithub
	now  int64
	hub  *Hub
	dir  string
	logs []string
	m    *engine.Model
}

// newBox is a Mac connected to the fake GitHub, its key still in the rc.6 file, both runners downloaded.
func newBox(t *testing.T) *box {
	_, p := testKey(t)
	b := &box{gh: newGithub(t), now: 1_800_000_000_000, dir: t.TempDir(), m: &engine.Model{}}
	must(t, os.MkdirAll(Dir(b.dir), 0o700))
	must(t, os.WriteFile(filepath.Join(Dir(b.dir), "app.json"), []byte(`{"org":"acme","appId":4242,"slug":"acme-box-runners-0a1b"}`), 0o600))
	must(t, os.WriteFile(filepath.Join(Dir(b.dir), "app.pem"), []byte(p), 0o600))
	must(t, os.MkdirAll(ToolsDir(b.dir), 0o700))
	for _, k := range Kinds {
		must(t, os.WriteFile(RunnerTarball(b.dir, k, RunnerPins[k]), []byte("tgz"), 0o600))
	}
	b.hub = NewHub(HubDeps{Sys: Sys{Now: func() int64 { return b.now }, Fetch: b.gh.fetch, Key: &memoryKey{}}, Support: b.dir, Log: func(l, _ string) { b.logs = append(b.logs, l) }})
	return b
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

// warm is what the agent does each turn: probe, then the warm VMs KeepWarm asks for, each given a runner.
func (b *box) warm(t *testing.T, noSecrets bool) {
	b.hub.Probe()
	n := 0
	for _, f := range KeepWarm(b.m, "", b.hub, func() string { n++; return fmt.Sprintf("tb-warm-%08d", n) }) {
		if _, _, err := b.hub.Jit(f.VM, f.Kind, noSecrets); err != nil {
			b.hub.WarmEnded(f.Kind)
			continue
		}
		b.m.Warm.Set(f.VM, &engine.Warm{VM: f.VM, Kind: f.Kind, MemoryGB: f.MemoryGB})
	}
}

func labelsOf(c call) []string {
	var out []string
	for _, l := range c.body.(map[string]any)["labels"].([]any) {
		out = append(out, l.(string))
	}
	return out
}

func TestAWarmVMRegistersAOneJobRunner(t *testing.T) {
	b := newBox(t)
	asks := KeepWarm(b.m, "", b.hub, nil)
	if len(asks) != 2 || asks[0].Kind != "linux" || asks[1].Kind != "macos" || asks[0].MemoryGB != 4 || asks[1].MemoryGB != 8 || asks[0].Type != "warm-wanted" || !regexp.MustCompile(`^tb-warm-[0-9a-f]{8}$`).MatchString(asks[0].VM) {
		t.Fatalf("asked %+v", asks)
	}
	b.warm(t, false)
	jits := b.gh.jits()
	if len(jits) != 2 || !slices.Equal(labelsOf(jits[0]), []string{"self-hosted", "Linux", "ARM64", Label}) || !slices.Equal(labelsOf(jits[1]), []string{"self-hosted", "macOS", "ARM64", Label}) {
		t.Fatalf("jits %+v", jits)
	}
	if want := `{"name":"tb-warm-00000001","runner_group_id":7,"labels":["self-hosted","Linux","ARM64","taskbox"],"work_folder":"_work"}`; jits[0].raw != want {
		t.Fatalf("jit body %s", jits[0].raw)
	}
	// Keeping warm asks for nothing more while both wait.
	if asks := KeepWarm(b.m, "", b.hub, nil); len(asks) != 0 {
		t.Fatalf("asked %+v", asks)
	}
	// The linux one takes a job: one more is asked for.
	b.m.Warm.Delete("tb-warm-00000001")
	if asks := KeepWarm(b.m, "", b.hub, nil); len(asks) != 1 || asks[0].Kind != "linux" {
		t.Fatalf("asked %+v", asks)
	}
	gone, err := b.hub.DeleteRunner(100)
	if !gone || err != nil || b.gh.runners[100] {
		t.Fatalf("deleted %v %v", gone, err)
	}
	if c := b.gh.calls[len(b.gh.calls)-1]; c.method != "DELETE" || c.path != "/orgs/acme/actions/runners/100" {
		t.Fatalf("last call %+v", c)
	}
	// Deleted already counts as gone.
	if gone, err := b.hub.DeleteRunner(100); !gone || err != nil {
		t.Fatal("a runner gone already isn't gone")
	}
	// The App's key moved into the keychain at its first read, and the file went.
	if _, err := os.Stat(filepath.Join(Dir(b.dir), "app.pem")); err == nil {
		t.Fatal("app.pem left")
	}
	if enc, id, err := b.hub.Jit("tb-x", "linux", false); enc != "JIT-102" || id != 102 || err != nil {
		t.Fatalf("jit %q %d %v", enc, id, err)
	}
}

func TestANoSecretsBoxRegistersUnderItsOwnLabel(t *testing.T) {
	b := newBox(t)
	b.warm(t, true)
	for _, c := range b.gh.jits() {
		if l := labelsOf(c); !slices.Contains(l, NoSecretsLabel) || slices.Contains(l, Label) {
			t.Fatalf("labels %q", l)
		}
	}
}

func TestARefusedKeyRaisesTheCheckUntilGithubTakesItAgain(t *testing.T) {
	b := newBox(t)
	b.gh.refuseKey = true
	b.warm(t, false)
	if !slices.Equal(b.hub.Failing(), []string{"github"}) || b.m.Warm.Len() != 0 {
		t.Fatalf("failing %q, warm %d", b.hub.Failing(), b.m.Warm.Len())
	}
	// Not asked again every turn.
	if asks := KeepWarm(b.m, "", b.hub, nil); len(asks) != 0 {
		t.Fatalf("asked %+v", asks)
	}
	b.now += WarmAgainMs
	if asks := KeepWarm(b.m, "", b.hub, nil); len(asks) != 2 {
		t.Fatalf("asked %+v", asks)
	}
	if want := "GitHub jobs need you: GitHub refuses acme-box-runners-0a1b's key: reconnect GitHub"; !slices.Contains(b.logs, want) {
		t.Fatalf("logs %q", b.logs)
	}
	b.gh.refuseKey = false
	b.hub.Probe()
	if len(b.hub.Failing()) != 1 {
		t.Fatal("asked again before 5 min")
	}
	b.now += ProbeEveryMs - WarmAgainMs
	b.hub.Probe()
	if len(b.hub.Failing()) != 0 || b.logs[len(b.logs)-1] != copy.Say("github.answers-again") {
		t.Fatalf("failing %q, logs %q", b.hub.Failing(), b.logs)
	}
}

func TestRecheckProvesARaisedCheckAtOnce(t *testing.T) {
	b := newBox(t)
	b.gh.refuseKey = true
	b.warm(t, false)
	b.gh.refuseKey = false
	b.hub.Recheck()
	if len(b.hub.Failing()) != 0 {
		t.Fatal("still failing")
	}
}

func TestNothingWarmsWhileUnwantedOrNotReady(t *testing.T) {
	b := newBox(t)
	// The engine's rule says no (GitHub's connection not proved, say).
	if asks := KeepWarm(b.m, "waiting for GitHub", b.hub, nil); len(asks) != 0 {
		t.Fatalf("asked %+v", asks)
	}
	must(t, os.Remove(RunnerTarball(b.dir, "macos", RunnerPins["macos"])))
	if asks := KeepWarm(b.m, "", b.hub, nil); len(asks) != 0 || b.hub.Ready() {
		t.Fatalf("asked %+v", asks)
	}
	// Not connected: no record.
	c := newBox(t)
	must(t, os.Remove(filepath.Join(Dir(c.dir), "app.json")))
	if c.hub.Ready() {
		t.Fatal("ready with no App")
	}
	if _, _, err := c.hub.Jit("tb-x", "linux", false); err == nil || err.Error() != copy.Say("need.github") || len(c.hub.Failing()) != 1 {
		t.Fatalf("jit %v", err)
	}
}

func TestRunnersJoinTaskboxsOwnGroup(t *testing.T) {
	b := newBox(t)
	b.warm(t, false)
	var made *call
	for i, c := range b.gh.calls {
		if c.method == "POST" && strings.HasSuffix(c.path, "/runner-groups") {
			made = &b.gh.calls[i]
		}
	}
	if made == nil || made.raw != `{"name":"taskbox","visibility":"all","allows_public_repositories":false}` {
		t.Fatalf("made %+v", made)
	}
	jits := b.gh.jits()
	if len(jits) != 2 {
		t.Fatalf("%d jits", len(jits))
	}
	for _, c := range jits {
		if c.body.(map[string]any)["runner_group_id"] != float64(7) {
			t.Fatalf("group %v", c.body)
		}
	}
	// Read once per installation token: the second jit didn't ask for the groups again.
	n := 0
	for _, c := range b.gh.calls {
		if strings.HasSuffix(c.path, "/runner-groups") {
			n++
		}
	}
	if n != 2 {
		t.Fatalf("%d group calls", n)
	}
}

func TestAFreePlanUsesTheDefaultGroupButNeverAPublicOne(t *testing.T) {
	ok := newBox(t)
	ok.gh.free = true
	ok.warm(t, false)
	if jits := ok.gh.jits(); len(jits) != 2 || jits[0].body.(map[string]any)["runner_group_id"] != float64(1) {
		t.Fatalf("jits %+v", jits)
	}

	open := newBox(t)
	open.gh.free = true
	open.gh.groups[0].AllowsPublicRepositories = true
	open.warm(t, false)
	if len(open.gh.jits()) != 0 || len(open.hub.Failing()) != 1 {
		t.Fatalf("jits %d, failing %q", len(open.gh.jits()), open.hub.Failing())
	}
	if want := "lets public repositories use its runners, so taskbox registers none there: turn off Allow public repositories at https://github.com/organizations/acme/settings/actions/runner-groups/1"; !strings.Contains(strings.Join(open.logs, "\n"), want) {
		t.Fatalf("logs %q", open.logs)
	}
}

func TestRunnerGone(t *testing.T) {
	b := newBox(t)
	_, id, err := b.hub.Jit("tb-x", "linux", false)
	must(t, err)
	if gone, known := b.hub.RunnerGone(id); gone || !known {
		t.Fatalf("online: %v %v", gone, known)
	}
	b.gh.offline = true
	if gone, known := b.hub.RunnerGone(id); !gone || !known {
		t.Fatalf("offline: %v %v", gone, known)
	}
	delete(b.gh.runners, id)
	if gone, known := b.hub.RunnerGone(id); !gone || !known {
		t.Fatalf("deleted: %v %v", gone, known)
	}
	b.gh.unreached = true
	if _, known := b.hub.RunnerGone(id); known {
		t.Fatal("GitHub unreached said something")
	}
}

func TestEnsureRunners(t *testing.T) {
	dir := t.TempDir()
	body := []byte("runner-bytes")
	sha := sha256Hex(body)
	pins := map[string]Pin{"linux": {"1.0.0", "https://example.invalid/l.tgz", sha}, "macos": {"1.0.0", "https://example.invalid/m.tgz", sha}}
	fetched := 0
	f := func(q Request) (Response, error) {
		if !q.Follow || q.Max != RunnerMax || q.TimeoutMs != 900_000 || q.Headers["User-Agent"] != "taskbox" {
			t.Errorf("asked %+v", q)
		}
		fetched++
		return Response{Status: 200, Body: body}, nil
	}
	if why := EnsureRunners(f, dir, pins); why != "" {
		t.Fatal(why)
	}
	if got, _ := os.ReadFile(RunnerTarball(dir, "linux", pins["linux"])); string(got) != "runner-bytes" {
		t.Fatalf("kept %q", got)
	}
	if why := EnsureRunners(f, dir, pins); why != "" || fetched != 2 {
		t.Fatalf("%q, fetched %d", why, fetched)
	}
	bad := map[string]Pin{"linux": pins["linux"], "macos": {"2.0.0", pins["macos"].URL, strings.Repeat("0", 64)}}
	if why := EnsureRunners(f, dir, bad); why != copy.Say("github.runner-mismatch", "version", "2.0.0") {
		t.Fatalf("why %q", why)
	}
	if _, err := os.Stat(RunnerTarball(dir, "macos", bad["macos"])); err == nil {
		t.Fatal("a mismatched runner was kept")
	}
	offline := func(Request) (Response, error) { return Response{}, errors.New("down") }
	if why := EnsureRunners(offline, t.TempDir(), pins); why != copy.Say("github.runner-offline", "version", "1.0.0", "why", "offline") {
		t.Fatalf("why %q", why)
	}
}

func TestGet(t *testing.T) {
	for _, c := range []struct {
		r    Response
		err  error
		why  string
		body string
	}{
		{Response{Status: 200, Body: []byte("x")}, nil, "", "x"},
		{Response{Status: 200}, nil, "", ""},
		{Response{Status: 404}, nil, "not-found", ""},
		{Response{Status: 500}, nil, "refused", ""},
		{Response{Status: 200, TooBig: true}, nil, "too-big", ""},
		{Response{}, errors.New("down"), "offline", ""},
	} {
		body, why := Get(func(Request) (Response, error) { return c.r, c.err }, "https://example.invalid", 10, 1000)
		if why != c.why || string(body) != c.body || (why == "" && body == nil) {
			t.Fatalf("%+v gave %q %q", c, body, why)
		}
	}
}

// GitHub's answers, checked (github-app.test.ts).

func TestInstallationProblem(t *testing.T) {
	rights := map[string]any{"organization_self_hosted_runners": "write", "metadata": "read"}
	one := func(change map[string]any) []Installation {
		r := map[string]any{"id": float64(9), "account": map[string]any{"login": "example-org"}, "target_type": "Organization", "repository_selection": "selected", "permissions": rights}
		for k, v := range change {
			r[k] = v
		}
		list, ok := InstallationsOf([]any{r})
		if !ok {
			t.Fatalf("%+v unread", r)
		}
		return list
	}
	check := func(list []Installation, grew, waiting bool, why string) {
		t.Helper()
		_, bad := InstallationProblem(list, "example-org", "the-app")
		if bad == nil || bad.Grew != grew || bad.Waiting != waiting || !strings.Contains(bad.Why, why) {
			t.Fatalf("got %+v", bad)
		}
	}
	if got, bad := InstallationProblem(one(nil), "example-org", "the-app"); bad != nil || got.ID != 9 {
		t.Fatalf("got %+v %+v", got, bad)
	}
	check(nil, false, true, "")
	check(one(map[string]any{"repository_selection": "all"}), true, false, "All repositories")
	check(one(map[string]any{"account": map[string]any{"login": "other"}}), true, false, "")
	check(one(map[string]any{"permissions": map[string]any{"organization_self_hosted_runners": "write", "metadata": "read", "contents": "write"}}), true, false, "")
	check(one(map[string]any{"permissions": map[string]any{"metadata": "read"}}), false, true, "")
	check(append(one(nil), one(nil)...), true, false, "")
	// An App an earlier taskbox made, with Contents read: only a new one will do.
	_, bad := InstallationProblem(one(map[string]any{"permissions": map[string]any{"organization_self_hosted_runners": "write", "metadata": "read", "contents": "read"}}), "example-org", "the-app")
	if bad == nil || !bad.Remake || !bad.Grew {
		t.Fatalf("got %+v", bad)
	}
	if got := one(map[string]any{"suspended_at": "2026-01-01T00:00:00Z"}); !got[0].Suspended {
		t.Fatal("not suspended")
	}
	if got := one(map[string]any{"suspended_at": nil}); got[0].Suspended {
		t.Fatal("suspended by null")
	}
	for _, raw := range []any{nil, map[string]any{}, []any{"x"}, []any{map[string]any{"id": -1}}, []any{map[string]any{"id": 1.5}}} {
		if _, ok := InstallationsOf(raw); ok {
			t.Fatalf("%v read", raw)
		}
	}
}

func TestGroupsOf(t *testing.T) {
	got, ok := GroupsOf(map[string]any{"runner_groups": []any{map[string]any{"id": float64(1), "name": "Default", "default": true, "allows_public_repositories": false}, map[string]any{"id": float64(2), "name": "x"}}})
	if !ok || len(got) != 2 || got[0] != (RunnerGroup{1, "Default", true, false}) || got[1] != (RunnerGroup{2, "x", false, true}) {
		t.Fatalf("got %+v", got)
	}
	for _, raw := range []any{nil, []any{}, map[string]any{"runner_groups": []any{map[string]any{"id": float64(1)}}}} {
		if _, ok := GroupsOf(raw); ok {
			t.Fatalf("%v read", raw)
		}
	}
}

func TestTheAppsJWT(t *testing.T) {
	priv, p := testKey(t)
	jwt, err := AppJwt(1234, p, 1_800_000_000_000)
	must(t, err)
	parts := strings.Split(jwt, ".")
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	h := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	must(t, rsa.VerifyPKCS1v15(&priv.PublicKey, crypto.SHA256, h[:], sig))
	head, _ := base64.RawURLEncoding.DecodeString(parts[0])
	body, _ := base64.RawURLEncoding.DecodeString(parts[1])
	if string(head) != `{"alg":"RS256","typ":"JWT"}` || string(body) != `{"iat":1799999940,"exp":1800000540,"iss":"1234"}` {
		t.Fatalf("%s.%s", head, body)
	}
	// PKCS#8 is taken too.
	der, _ := x509.MarshalPKCS8PrivateKey(priv)
	if _, err := AppJwt(1, string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})), 0); err != nil {
		t.Fatal(err)
	}
	if _, err := AppJwt(1, "not a key", 0); err == nil {
		t.Fatal("signed with no key")
	}
}

func TestPathPartIsEncodeURIComponent(t *testing.T) {
	if got := pathPart("a-b_c.d!e~f*g'h(i)j k/l?é"); got != "a-b_c.d!e~f*g'h(i)j%20k%2Fl%3F%C3%A9" {
		t.Fatal(got)
	}
}

// The App's key (github-key.test.ts): an rc.6 file moves in the first time it is read and goes; a keychain that
// won't say is a failure that passes, never "connect GitHub".

const keyPEM = "-----BEGIN RSA PRIVATE KEY-----\nnot a real key\n-----END RSA PRIVATE KEY-----\n"

var rec = Record{Org: "an-org", AppID: 7, Slug: "the-app"}

func support(t *testing.T, file bool) string {
	dir := t.TempDir()
	must(t, os.MkdirAll(Dir(dir), 0o700))
	must(t, os.WriteFile(filepath.Join(Dir(dir), "app.json"), []byte(`{"org":"an-org","appId":7,"slug":"the-app"}`), 0o600))
	if file {
		must(t, os.WriteFile(filepath.Join(Dir(dir), "app.pem"), []byte(keyPEM), 0o600))
	}
	return dir
}

func pemLeft(dir string) bool {
	_, err := os.Stat(filepath.Join(Dir(dir), "app.pem"))
	return err == nil
}

func readOK(t *testing.T, dir string, key Key, want string) {
	t.Helper()
	got, why := ReadGithub(dir, key)
	if why != "" || got == nil || got.Rec != rec || got.Pem != want {
		t.Fatalf("got %+v %q", got, why)
	}
}

func TestAnRc6KeyFileMovesIntoTheKeychain(t *testing.T) {
	dir := support(t, true)
	key := &memoryKey{}
	readOK(t, dir, key, keyPEM)
	if key.pem != keyPEM || pemLeft(dir) {
		t.Fatal("not moved")
	}
	readOK(t, dir, key, keyPEM)
}

func TestAKeychainThatWontKeepIt(t *testing.T) {
	dir := support(t, true)
	key := &memoryKey{refuse: "the login keychain refused (OSStatus -25308)"}
	// A read that fails is no answer, so it says why rather than use the file.
	if got, why := ReadGithub(dir, key); got != nil || why != copy.Say("github.key-unread", "why", key.refuse) || !pemLeft(dir) {
		t.Fatalf("got %+v %q", got, why)
	}
	readOK(t, dir, &memoryKey{noWrite: true}, keyPEM)
	if !pemLeft(dir) {
		t.Fatal("the file went though the keychain didn't keep it")
	}
	key.refuse = ""
	readOK(t, dir, key, keyPEM)
	if pemLeft(dir) {
		t.Fatal("app.pem left")
	}
}

func TestTheKeychainsKeyIsUsed(t *testing.T) {
	dir := support(t, true)
	readOK(t, dir, &memoryKey{pem: "the keychain's", has: true}, "the keychain's")
	if pemLeft(dir) {
		t.Fatal("app.pem left")
	}
}

func TestNotConnected(t *testing.T) {
	if got, why := ReadGithub(filepath.Join(t.TempDir(), "x"), &memoryKey{pem: keyPEM, has: true}); got != nil || why != "" {
		t.Fatal("connected with no record")
	}
	if got, why := ReadGithub(support(t, false), &memoryKey{}); got != nil || why != "" {
		t.Fatal("connected with no key")
	}
	for _, bad := range []string{`{"org":"a/b","appId":7,"slug":"s"}`, `{"org":"a","appId":7.5,"slug":"s"}`, `{"org":"a","appId":7}`, `null`, `[]`, `x`} {
		dir := support(t, true)
		must(t, os.WriteFile(filepath.Join(Dir(dir), "app.json"), []byte(bad), 0o600))
		if got, why := ReadGithub(dir, &memoryKey{}); got != nil || why != "" {
			t.Fatalf("%s read", bad)
		}
	}
}

// fakeItem is a keychain item in memory.
type fakeItem struct {
	reads  int
	value  string
	has    bool
	refuse bool
}

func (f *fakeItem) Read() (string, bool, error) {
	f.reads++
	if f.refuse {
		return "", false, errors.New("locked")
	}
	return f.value, f.has, nil
}
func (f *fakeItem) Write(v string) error { f.value, f.has = v, true; return nil }
func (f *fakeItem) Forget() error        { f.value, f.has = "", false; return nil }

func TestTheKeychainItemIsReadOnce(t *testing.T) {
	item := &fakeItem{value: keyPEM, has: true}
	key := KeychainKey(item)
	for range 2 {
		if p, ok, err := key.Read(); p != keyPEM || !ok || err != nil {
			t.Fatal(p, ok, err)
		}
	}
	if item.reads != 1 {
		t.Fatalf("%d reads", item.reads)
	}
	must(t, key.Write("new"))
	if p, _, _ := key.Read(); p != "new" || item.value != "new" {
		t.Fatal(p)
	}
	must(t, key.Forget())
	if _, ok, _ := key.Read(); ok || item.has || item.reads != 1 {
		t.Fatalf("forgot: %v %v %d", ok, item.has, item.reads)
	}
}

func TestAFailedReadIsntKept(t *testing.T) {
	item := &fakeItem{value: keyPEM, has: true, refuse: true}
	key := KeychainKey(item)
	if _, _, err := key.Read(); err == nil || err.Error() != "locked" {
		t.Fatal(err)
	}
	item.refuse = false
	if p, _, _ := key.Read(); p != keyPEM || item.reads != 2 {
		t.Fatal(p, item.reads)
	}
}

// The pins are versions.json's (go/internal/github/pins.go is written in by hand).
func TestPinsMatchVersionsJSON(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "versions.json"))
	must(t, err)
	var v struct {
		Tart        Pin `json:"tart"`
		Runner      Pin `json:"runner"`
		RunnerLinux Pin `json:"runnerLinux"`
		Images      map[string]struct {
			Image string `json:"image"`
		} `json:"images"`
	}
	must(t, json.Unmarshal(raw, &v))
	if TartPin != v.Tart {
		t.Fatalf("tart pin %+v; versions.json has %+v", TartPin, v.Tart)
	}
	if RunnerPins["macos"] != v.Runner || RunnerPins["linux"] != v.RunnerLinux {
		t.Fatalf("runner pins %+v; versions.json has %+v and %+v", RunnerPins, v.Runner, v.RunnerLinux)
	}
	if RunnerImage["linux"] != v.Images["linux"].Image || RunnerImage["macos"] != v.Images["macosXcode"].Image {
		t.Fatalf("images %+v; versions.json has %+v", RunnerImage, v.Images)
	}
}
