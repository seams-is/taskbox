// Package keys is this Mac's device key (src/shell/keys.ts): a P-256 key made in the Secure Enclave by Apple's
// sc_auth, used through Apple's ssh-keygen and its Secure Enclave provider. It is presence-free, so the background
// process can sign every read and answer; it says which Mac signed, never that a person was there. The handle file
// names the enclave key and holds no secret: copied to another Mac it signs nothing. And the person key, as
// Taskbox.app says it.
package keys

import (
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/peer"
	"github.com/seams-is/taskbox/go/internal/run"
)

const (
	SSHKeygen  = "/usr/bin/ssh-keygen"
	ScAuth     = "/usr/sbin/sc_auth"
	SKProvider = "/usr/lib/ssh-keychain.dylib"
	Ioreg      = "/usr/sbin/ioreg"
	// PersonArg asks Taskbox.app for this Mac's person key: a second Secure Enclave key, made by the app with the
	// access control .userPresence, so each signature needs Touch ID or this Mac's login password. Only the app
	// signs with it, and only the app reads it, from its protected keychain.
	PersonArg = "--person-key"
	signMs    = 20_000
	signTries = 2
	LockedMs  = 10_000
)

// DeviceLabel is a new device key's label: name (taskbox, or taskbox-dev in a dev build) then -device- and a random
// tag, so no two keys share one: ssh-keygen -K names its files by label, and a dev build's keys are never the
// install's.
func DeviceLabel(name string) string {
	b := make([]byte, 4)
	rand.Read(b)
	return name + "-device-" + hex.EncodeToString(b)
}

// Options are what EnclaveKey needs beside the runner and folder: this user's uid (for the screen lock), a sleep,
// the log, and the install's folder name (for the label).
type Options struct {
	UID   int
	Sleep func(ms int64)
	Log   func(line string)
	Name  string
}

// do runs argv; a refused argv (a bug) is a run that never started.
func do(r run.Runner, argv []string, o run.Options) run.Result {
	res, err := r(argv, o)
	if err != nil {
		return run.Result{Stderr: err.Error()}
	}
	return res
}

// code is String(r.code): the exit, or "null" for none.
func code(r run.Result) string {
	if r.Code == nil {
		return "null"
	}
	return strconv.Itoa(*r.Code)
}

// keyLine is a .pub file's first two words: type and base64.
func keyLine(text string) string {
	w := strings.Fields(text)
	return strings.Join(w[:min(2, len(w))], " ")
}

// EnclaveKey is the key in dir, or a new one made there; or why the Secure Enclave can't be used.
// A new key is made only while this Mac is unlocked. While it's locked, macOS keeps the keychain locked and doesn't
// publish a new Secure Enclave key to it, so ssh-keygen can neither list nor sign with the key sc_auth just made
// (sc_auth itself still shows it). So it waits for the unlock, and a make the lock cut short is tried again after it.
func EnclaveKey(r run.Runner, dir string, o Options) (peer.DeviceKey, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return nil, err
	}
	handle := filepath.Join(dir, "device")
	for told := false; !exists(handle + ".pub"); {
		if locked(r, o.UID) {
			if !told {
				o.Log(copy.Say("key.locked"))
			}
			told = true
			o.Sleep(LockedMs)
			continue
		}
		if made := makeKey(r, dir, handle, DeviceLabel(o.Name)); made != "" && !locked(r, o.UID) {
			return nil, errors.New(made)
		}
	}
	b, err := os.ReadFile(handle + ".pub")
	if err != nil {
		return nil, err
	}
	key := keyLine(string(b))
	if peer.SkKeyProblem(key) != "" {
		return nil, errors.New(copy.Say("key.not-enclave", "handle", handle))
	}
	return &enclave{r: r, handle: handle, key: key, log: o.Log}, nil
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

type enclave struct {
	r      run.Runner
	handle string
	key    string
	log    func(string)
	// One sign at a time, and a sign that fails is tried once more. While signs ran side by side (a log being
	// followed, the 15 s peer reads, replies), Apple's provider now and then gave back exit 0 and a signature that
	// didn't check, or exit 255. A retried sign is said in the log with what came back; a timed-out one isn't retried.
	turn sync.Mutex
}

func (e *enclave) Key() string { return e.key }

func (e *enclave) signOnce(message, namespace string) (run.Result, error) {
	return e.r([]string{SSHKeygen, "-Y", "sign", "-n", namespace, "-f", e.handle}, run.Options{LimitMs: signMs, MaxBytes: 8_000, Stdin: []byte(message), Env: map[string]string{"SSH_SK_PROVIDER": SKProvider}})
}

// Sign is an armoured SSH signature over message, under namespace ("" is peer.PeerNS).
func (e *enclave) Sign(message, namespace string) (string, error) {
	if namespace == "" {
		namespace = peer.PeerNS
	}
	e.turn.Lock()
	defer e.turn.Unlock()
	r, err := e.signOnce(message, namespace)
	if err != nil {
		return "", err
	}
	for tries := 1; ; tries++ {
		if r.Ok() && peer.SignsInProcess(e.key, []byte(message), r.Stdout, namespace, false) {
			return r.Stdout, nil
		}
		if r.TimedOut || tries >= signTries {
			break
		}
		e.log(copy.Say("key.signed-again", "what", signedWhat(r)))
		if r, err = e.signOnce(message, namespace); err != nil {
			return "", err
		}
	}
	return "", errors.New(copy.Say("key.didnt-sign", "what", signedWhat(r)))
}

var signingRe = regexp.MustCompile(`^Signing data on standard input`)

// signedWhat is what a sign that didn't check gave back, for the log: its exit and ssh-keygen's last words (exit
// 255 is any failure of sig_sign in ssh-keygen.c, most often the provider's sk_sign refusing), or the signature's
// flags and counter (neither is secret) when it parsed but didn't check, so a provider fault can be told apart.
func signedWhat(r run.Result) string {
	if r.TimedOut {
		return copy.Say("key.sign-timeout", "s", strconv.Itoa(signMs/1000))
	}
	// Its last two lines: the provider's own error (CryptoTokenKit's), then ssh-keygen's "Signing (stdin) failed".
	var said []string
	for _, l := range strings.Split(r.Stderr, "\n") {
		if l = strings.TrimSpace(l); l != "" && !signingRe.MatchString(l) {
			said = append(said, l)
		}
	}
	text := js.Slice(strings.Join(said[max(0, len(said)-2):], " / "), 300)
	if !r.Ok() {
		if text == "" {
			text = copy.Say("words.said-nothing")
		}
		return copy.Say("key.sign-exit", "code", code(r), "said", text)
	}
	if p := peer.ParseSshsig(r.Stdout); p != nil {
		return copy.Say("key.sign-unchecked", "flags", strconv.Itoa(int(p.Flags)), "counter", strconv.FormatUint(uint64(binary.BigEndian.Uint32(p.Counter)), 10))
	}
	return copy.Say("key.sign-unreadable", "bytes", strconv.Itoa(js.Len(r.Stdout)))
}

// makeKey makes a presence-free key (-t none), so the background process can sign. The label is new (DeviceLabel),
// so the one key listed under it is the one made just now, and a failure deletes it rather than leave it in the
// Secure Enclave. "" when it is made and kept as handle.
func makeKey(r run.Runner, dir, handle, label string) string {
	listed := func() ([]string, bool) {
		res := do(r, []string{ScAuth, "list-ctk-identities"}, run.Options{LimitMs: 30_000, MaxBytes: 200_000})
		if !res.Ok() {
			return nil, false
		}
		return peer.LabelHashes(res.Stdout, label), true
	}
	failed := func(why string) string {
		hashes, ok := listed()
		if !ok {
			return copy.Say("key.left", "why", why, "label", label)
		}
		commands := ""
		for _, h := range hashes {
			if do(r, []string{ScAuth, "delete-ctk-identity", "-h", h}, run.Options{LimitMs: 30_000, MaxBytes: 64_000}).Ok() {
				continue
			}
			c := copy.Say("key.delete-command", "hash", h)
			if commands == "" {
				commands = c
			} else {
				commands = copy.Say("words.and-also", "a", commands, "b", c)
			}
		}
		if commands != "" {
			return copy.Say("key.left-delete", "why", why, "commands", commands)
		}
		return why
	}
	res := do(r, []string{ScAuth, "create-ctk-identity", "-l", label, "-k", "p-256-ne", "-t", "none"}, run.Options{LimitMs: 60_000, MaxBytes: 64_000})
	if !res.Ok() {
		return failed(copy.Say("key.make-failed", "code", code(res)))
	}
	made, _ := listed()
	if len(made) != 1 {
		if len(made) > 0 {
			return failed(copy.Say("key.made-many", "n", len(made), "label", label))
		}
		return failed(copy.Say("key.made-none", "label", label))
	}
	tmp, err := os.MkdirTemp(dir, "export-")
	if err != nil {
		return failed(copy.Say("key.cant-keep", "dir", dir, "why", err.Error()))
	}
	defer os.RemoveAll(tmp)
	why, err := export(r, dir, tmp, handle, made[0])
	if err != nil {
		os.Remove(handle)
		os.Remove(filepath.Join(dir, "made"))
		return failed(copy.Say("key.cant-keep", "dir", dir, "why", err.Error()))
	}
	if why != "" {
		return failed(why)
	}
	return ""
}

// export has ssh-keygen -K write every key the provider holds into tmp, a file per label; it asks before it writes
// over one, and other keys can share a label, so it is told yes. Only the pair whose point hash is hash is kept, as
// handle. why: it didn't list it; err: it couldn't be kept.
func export(r run.Runner, dir, tmp, handle, hash string) (why string, err error) {
	got := do(r, []string{SSHKeygen, "-w", SKProvider, "-K", "-N", ""}, run.Options{LimitMs: 60_000, MaxBytes: 64_000, Cwd: tmp, Stdin: []byte(strings.Repeat("y\n", 1000)), Env: map[string]string{"SSH_SK_PROVIDER": SKProvider, "SSH_ASKPASS": "/usr/bin/true", "SSH_ASKPASS_REQUIRE": "force"}})
	if !got.Ok() {
		return copy.Say("key.unreadable", "code", code(got)), nil
	}
	files, err := os.ReadDir(tmp)
	if err != nil {
		return "", err
	}
	pub := ""
	for _, f := range files {
		if !strings.HasSuffix(f.Name(), ".pub") {
			continue
		}
		b, err := os.ReadFile(filepath.Join(tmp, f.Name()))
		if err != nil {
			return "", err
		}
		if line := keyLine(string(b)); peer.SkKeyProblem(line) == "" && peer.PointHash(line) == hash {
			pub = f.Name()
			break
		}
	}
	if pub == "" {
		return copy.Say("key.unlisted"), nil
	}
	if err := os.WriteFile(filepath.Join(dir, "made"), []byte(hash+"\n"), 0o600); err != nil {
		return "", err
	}
	if err := os.Rename(filepath.Join(tmp, strings.TrimSuffix(pub, ".pub")), handle); err != nil {
		return "", err
	}
	return "", os.Rename(filepath.Join(tmp, pub), handle+".pub")
}

// locked is whether this user's screen is locked, from ioreg's console sessions. Unknown counts as unlocked.
func locked(r run.Runner, uid int) bool {
	line := ""
	// The root entry runs to hundreds of KB; only the one line of console sessions is kept.
	res := do(r, []string{Ioreg, "-n", "Root", "-d1"}, run.Options{LimitMs: 10_000, MaxBytes: 64_000, OnLine: func(l string) {
		if strings.Contains(l, `"IOConsoleUsers" =`) {
			line = l
		}
	}})
	return res.Ok() && peer.ScreenLocked(line, uid)
}
