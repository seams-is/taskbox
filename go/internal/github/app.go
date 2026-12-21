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
	"math"
	"strconv"
	"strings"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
)

// The App's calls to GitHub's API (setup/github-app.ts): as the App itself with a fresh JWT for each call, or with
// an installation token.

const (
	API         = "https://api.github.com"
	CallLimitMs = 30_000
	// AnswerMax caps what an API answer is read to: GitHub's answers here are a few KB.
	AnswerMax = 4 << 20
)

// Key is where the App's private key is kept: the login keychain (KeychainKey), a fake in tests. Read: the key, ok
// false when none is kept; err when the keychain couldn't say, so a failed read is never taken for no key.
type Key interface {
	Read() (pem string, ok bool, err error)
	Write(pem string) error
	Forget() error
}

// Sys is what the App's calls need of the machine: the clock for its JWT and token, fetch, and where its key is kept.
type Sys struct {
	Now   func() int64
	Fetch Fetch
	Key   Key
}

// Permissions are the App's rights, and nothing else: runners for the org, and the metadata read that comes with
// every App. It reads no repository's contents.
var Permissions = map[string]string{"organization_self_hosted_runners": "write", "metadata": "read"}

// oldPermissions are what an App made before v4.0.0-rc.6 has: Contents read too, which taskbox never used.
var oldPermissions = map[string]string{"organization_self_hosted_runners": "write", "metadata": "read", "contents": "read"}

// SameRights is whether got (a JSON value as read) is exactly want.
func SameRights(got any, want map[string]string) bool {
	g, ok := got.(map[string]any)
	if !ok || len(g) != len(want) {
		return false
	}
	for k, v := range want {
		if s, ok := g[k].(string); !ok || s != v {
			return false
		}
	}
	return true
}

func rightsWords() string { return copy.Say("connect.rights") }

// safeInt is Number.isSafeInteger of a JSON value as read.
func safeInt(v any) (int64, bool) {
	f, ok := v.(float64)
	if !ok || f != math.Trunc(f) || math.Abs(f) > 1<<53-1 {
		return 0, false
	}
	return int64(f), true
}

func object(v any) map[string]any {
	if m, ok := v.(map[string]any); ok {
		return m
	}
	return map[string]any{}
}

func strOf(v any) string {
	s, _ := v.(string)
	return s
}

// printable is s with all but printable ASCII cut, at most 40 characters: an account name GitHub gave, said back.
func printable(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r >= 0x20 && r <= 0x7e {
			b.WriteRune(r)
		}
	}
	return js.Slice(b.String(), 40)
}

// Installation is one of the App's installations, as GitHub lists them.
type Installation struct {
	ID          int64
	Account     string
	AccountType string
	Selection   string
	Permissions map[string]any
	Suspended   bool
}

// InstallationsOf reads GET /app/installations; ok false when it isn't a list of installations.
func InstallationsOf(raw any) ([]Installation, bool) {
	list, ok := raw.([]any)
	if !ok {
		return nil, false
	}
	out := []Installation{}
	for _, i := range list {
		r, ok := i.(map[string]any)
		if !ok {
			return nil, false
		}
		acc := object(r["account"])
		id, ok := safeInt(r["id"])
		if !ok || id <= 0 {
			return nil, false
		}
		typ := strOf(acc["type"])
		if t, ok := r["target_type"].(string); ok {
			typ = t
		}
		perms, ok := r["permissions"].(map[string]any)
		if !ok {
			perms = map[string]any{}
		}
		s, has := r["suspended_at"]
		out = append(out, Installation{ID: id, Account: strOf(acc["login"]), AccountType: typ, Selection: strOf(r["repository_selection"]), Permissions: perms, Suspended: has && s != nil})
	}
	return out, true
}

// InstallFail is why an installation won't do. Grew: the App reaches more than it should, so its key is never used.
// Waiting: not installed yet, or waiting for the admin's click. Remake: only a new App will do (one made by an
// earlier taskbox, with more rights than taskbox needs). Where: "install", "permissions" or "configure".
type InstallFail struct {
	Why     string
	Grew    bool
	Waiting bool
	Where   string
	Remake  bool
}

// InstallationProblem is the one installation the App has on org, or why it won't do.
func InstallationProblem(list []Installation, org, slug string) (Installation, *InstallFail) {
	if len(list) == 0 {
		return Installation{}, &InstallFail{Why: copy.Say("connect.not-installed", "org", org, "url", InstallPage(slug)), Waiting: true, Where: "install"}
	}
	if len(list) != 1 {
		return Installation{}, &InstallFail{Why: copy.Say("connect.installed-many", "n", len(list), "org", org), Grew: true}
	}
	one := list[0]
	if !strings.EqualFold(one.Account, org) || (one.AccountType != "" && one.AccountType != "Organization") {
		who := printable(one.Account)
		if who == "" {
			who = copy.Say("connect.an-account")
		}
		return one, &InstallFail{Why: copy.Say("connect.installed-elsewhere", "account", who, "org", org), Grew: true}
	}
	page := InstallationPage(org, one.ID)
	if one.Selection != "selected" {
		return one, &InstallFail{Why: copy.Say("connect.all-repos", "url", page), Grew: true, Where: "configure"}
	}
	if one.Suspended {
		return one, &InstallFail{Why: copy.Say("connect.suspended", "org", org, "url", page), Where: "configure"}
	}
	perms := any(one.Permissions)
	if SameRights(perms, oldPermissions) {
		return one, &InstallFail{Why: copy.Say("github.old-rights", "slug", slug, "org", org, "url", AppDeletePage(org, slug)), Grew: true, Remake: true}
	}
	if !SameRights(perms, Permissions) {
		for k, v := range one.Permissions {
			if want, ok := Permissions[k]; !ok || v != any(want) {
				return one, &InstallFail{Why: copy.Say("connect.install-rights", "rights", rightsWords()), Grew: true}
			}
		}
		return one, &InstallFail{Why: copy.Say("connect.install-lacks", "rights", rightsWords(), "url", page), Waiting: true, Where: "configure"}
	}
	return one, nil
}

// AppDeletePage is the App's own settings page whose Delete GitHub App button removes it.
func AppDeletePage(org, slug string) string {
	return "https://github.com/organizations/" + pathPart(org) + "/settings/apps/" + pathPart(slug) + "/advanced"
}

// InstallPage is where the App is installed.
func InstallPage(slug string) string { return "https://github.com/apps/" + slug + "/installations/new" }

// InstallationPage is the installation's own settings on GitHub: its repositories, its permissions to approve, suspend.
func InstallationPage(org string, id int64) string {
	return "https://github.com/organizations/" + pathPart(org) + "/settings/installations/" + strconv.FormatInt(id, 10)
}

// GroupName is the org's runner group taskbox's runners join: its own, made with public repositories turned off. An
// org whose plan has only the Default group uses that one. Either way, a group that lets public repositories use its
// runners is refused: a stranger's fork could then send its jobs here.
const GroupName = "taskbox"

// RunnerGroup is one of the org's runner groups.
type RunnerGroup struct {
	ID           int64
	Name         string
	IsDefault    bool
	AllowsPublic bool
}

// GroupsOf reads GET /orgs/{org}/actions/runner-groups; ok false when it isn't a list of groups.
func GroupsOf(raw any) ([]RunnerGroup, bool) {
	list, ok := object(raw)["runner_groups"].([]any)
	if !ok {
		return nil, false
	}
	out := []RunnerGroup{}
	for _, g := range list {
		r := object(g)
		id, ok := safeInt(r["id"])
		name, isStr := r["name"].(string)
		if !ok || id <= 0 || !isStr {
			return nil, false
		}
		// Unsaid counts as allowed: only GitHub's own false lets runners in.
		def, _ := r["default"].(bool)
		closed := r["allows_public_repositories"] == false
		out = append(out, RunnerGroup{ID: id, Name: name, IsDefault: def, AllowsPublic: !closed})
	}
	return out, true
}

// GroupPage is a runner group's settings on GitHub.
func GroupPage(org string, id int64) string {
	return "https://github.com/organizations/" + pathPart(org) + "/settings/actions/runner-groups/" + strconv.FormatInt(id, 10)
}

// GroupProblem is why runners mustn't join g, or "".
func GroupProblem(g RunnerGroup, org string) string {
	if g.AllowsPublic {
		return copy.Say("github.group-public", "group", g.Name, "org", org, "url", GroupPage(org, g.ID))
	}
	return ""
}

// GroupAnswer is RunnerGroupFor's: the group (Why and Status unset); or Why it is refused (public repositories
// allowed) and Open, its page; or Status, GitHub's odd answer, to try again.
type GroupAnswer struct {
	Group  RunnerGroup
	Why    string
	Open   string
	Status int
}

// RunnerGroupFor is the group to register runners in, made if it isn't there yet, read with an installation token.
// err: GitHub wasn't reached.
func RunnerGroupFor(f Fetch, token, org string) (GroupAnswer, error) {
	path := "/orgs/" + pathPart(org) + "/actions/runner-groups"
	r, err := APICall(f, "GET", path+"?per_page=100", token, nil)
	if err != nil {
		return GroupAnswer{}, err
	}
	var list []RunnerGroup
	ok := false
	if r.OK() {
		list, ok = GroupsOf(BodyOf(r))
	}
	if !ok {
		return GroupAnswer{Status: r.Status}, nil
	}
	var g *RunnerGroup
	for i := range list {
		if list[i].Name == GroupName && !list[i].IsDefault {
			g = &list[i]
			break
		}
	}
	if g == nil {
		made, err := APICall(f, "POST", path, token, js.Obj{{K: "name", V: GroupName}, {K: "visibility", V: "all"}, {K: "allows_public_repositories", V: false}})
		if err != nil {
			return GroupAnswer{}, err
		}
		if made.Status == 201 {
			if one, ok := GroupsOf(map[string]any{"runner_groups": []any{BodyOf(made)}}); ok && len(one) > 0 {
				g = &one[0]
			}
		}
		// A plan without runner groups (GitHub Free) refuses: the Default group it is, if it keeps public repositories out.
		for i := range list {
			if g == nil && list[i].IsDefault {
				g = &list[i]
			}
		}
	}
	if g == nil {
		return GroupAnswer{Status: r.Status}, nil
	}
	if why := GroupProblem(*g, org); why != "" {
		return GroupAnswer{Why: why, Open: GroupPage(org, g.ID)}, nil
	}
	return GroupAnswer{Group: *g}, nil
}

func b64url(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

// rsaKey reads the App's key: GitHub's download is PKCS#1; PKCS#8 is taken too, as Node's createPrivateKey does.
func rsaKey(pemText string) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode([]byte(pemText))
	if block == nil {
		return nil, errors.New(copy.Say("connect.no-key"))
	}
	if k, err := x509.ParsePKCS1PrivateKey(block.Bytes); err == nil {
		return k, nil
	}
	k, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if r, ok := k.(*rsa.PrivateKey); err == nil && ok {
		return r, nil
	}
	return nil, errors.New(copy.Say("connect.no-key"))
}

// AppJwt is an App JWT, RS256, valid for nine minutes and backdated one (GitHub's advice for clock drift).
func AppJwt(appID int64, pemText string, nowMs int64) (string, error) {
	key, err := rsaKey(pemText)
	if err != nil {
		return "", err
	}
	now := int64(math.Floor(float64(nowMs) / 1000))
	head := b64url(js.Marshal(js.Obj{{K: "alg", V: "RS256"}, {K: "typ", V: "JWT"}}))
	body := b64url(js.Marshal(js.Obj{{K: "iat", V: now - 60}, {K: "exp", V: now + 540}, {K: "iss", V: strconv.FormatInt(appID, 10)}}))
	h := sha256.Sum256([]byte(head + "." + body))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, h[:])
	if err != nil {
		return "", err
	}
	return head + "." + body + "." + b64url(sig), nil
}

// APICall is one call to the API with a limit, no redirect followed, and the version header. err only when GitHub
// can't be reached; every answer, a refusal too, is returned. body nil: none.
func APICall(f Fetch, method, path, auth string, body any) (Response, error) {
	h := headers()
	if auth != "" {
		h["Authorization"] = "Bearer " + auth // not copy: a header
	}
	var b []byte
	if body != nil {
		h["Content-Type"] = "application/json"
		b = js.Marshal(body)
	}
	return f(Request{Method: method, URL: API + path, Headers: h, Body: b, Max: AnswerMax, TimeoutMs: CallLimitMs})
}

// BodyOf is an answer's JSON, or nil when it isn't JSON.
func BodyOf(r Response) any {
	var v any
	if r.TooBig || json.Unmarshal(r.Body, &v) != nil {
		return nil
	}
	return v
}

// AppClient is GitHub as the App itself, with a fresh JWT for each call. Secret is told each JWT, to keep it out
// of logs.
type AppClient struct {
	sys    Sys
	secret func(string)
	AppID  int64
	pem    string
}

func NewAppClient(sys Sys, secret func(string), appID int64, pem string) *AppClient {
	return &AppClient{sys, secret, appID, pem}
}

// Call is one call as the App. err: no JWT could be made, or GitHub wasn't reached.
func (a *AppClient) Call(method, path string, body any) (Response, error) {
	j, err := AppJwt(a.AppID, a.pem, a.sys.Now())
	if err != nil {
		return Response{}, err
	}
	if a.secret != nil {
		a.secret(j)
	}
	return APICall(a.sys.Fetch, method, path, j, body)
}

func (a *AppClient) Installations() (Response, error) {
	return a.Call("GET", "/app/installations?per_page=100", nil)
}
