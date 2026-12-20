package peer_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/peer"
	"github.com/seams-is/taskbox/go/internal/peer/peertest"
)

// The HTTP between Macs (net.ts), on loopback: a fake receiver stands in for the background process.

func loopback(ip string) bool { return ip == "127.0.0.1" }

func TestPlaceOf(t *testing.T) {
	tailnet := func(ip string) bool { return strings.HasPrefix(ip, "100.") }
	ctx := context.Background()
	for address, want := range map[string]string{"100.64.0.2": "http://100.64.0.2:47821", "100.100.1.9:9000": "http://100.100.1.9:9000"} {
		if got, err := peer.URLOf(ctx, address, tailnet); err != nil || got != want {
			t.Errorf("%s: %s %v", address, got, err)
		}
	}
	for _, address := range []string{"192.168.1.20", "127.0.0.1:9000"} {
		if _, err := peer.URLOf(ctx, address, tailnet); err == nil || !strings.Contains(err.Error(), "taskbox doesn't talk to") {
			t.Errorf("%s: %v", address, err)
		}
	}
	if _, err := peer.URLOf(ctx, "[fd7a::5]:9000", tailnet); err == nil || !strings.Contains(err.Error(), "isn't a Mac's name") {
		t.Errorf("v6: %v", err)
	}
	if got, _ := peer.URLOf(ctx, "127.0.0.1:9000", func(string) bool { return true }); got != "http://127.0.0.1:9000" {
		t.Errorf("loopback allowed: %s", got)
	}
}

type fakeRecv struct {
	mu       sync.Mutex
	key      *peertest.Key
	got      []string
	uploaded string
	outputs  string
}

func (f *fakeRecv) Hello(direct bool) any {
	return js.Obj{{K: "ok", V: true}, {K: "direct", V: direct}}
}

func (f *fakeRecv) Receive(body json.RawMessage, from string) any {
	f.mu.Lock()
	f.got = append(f.got, from)
	f.mu.Unlock()
	return js.Obj{{K: "echo", V: json.RawMessage(body)}}
}

func (f *fakeRecv) ReceiveUpload(e json.RawMessage, body io.Reader) any {
	h := sha256.New()
	n, err := io.Copy(h, body)
	if err != nil {
		return js.Obj{{K: "ok", V: false}, {K: "why", V: err.Error()}}
	}
	f.mu.Lock()
	f.uploaded = hex.EncodeToString(h.Sum(nil))
	f.mu.Unlock()
	return js.Obj{{K: "size", V: n}, {K: "sha256", V: f.uploaded}, {K: "e", V: e}}
}

func (f *fakeRecv) ReceiveDownload(body json.RawMessage) (any, string) {
	if f.outputs == "" {
		return js.Obj{{K: "ok", V: false}, {K: "why", V: "none"}}, ""
	}
	e, _ := peer.Seal(f.key, peer.Out{Kind: "reply", From: "machine_x", To: "machine_y", At: 1})
	return e, f.outputs
}

func serve(t *testing.T, recv peer.Receiver, id *peer.Identity, allow peer.Allow) int {
	s, err := peer.Serve(recv, "127.0.0.1", 0, allow, id)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Stop)
	return s.Port
}

func roundTrips(t *testing.T, direct bool) {
	k := peertest.New(0)
	dir := t.TempDir()
	out := filepath.Join(dir, "outputs.tar")
	os.WriteFile(out, []byte("the outputs"), 0o600)
	recv := &fakeRecv{key: k, outputs: out}
	var id *peer.Identity
	pin := ""
	tlsOn := func(string) bool { return false }
	if direct {
		id = identity(t)
		pin = id.DER
		tlsOn = loopback
	}
	at := "127.0.0.1:" + strconv.Itoa(serve(t, recv, id, loopback))
	tr := peer.NewTransport(loopback, tlsOn, nil)
	defer tr.Close()

	var sawCert, sawAt string
	h, err := tr.Hello(at, 5*time.Second, func(c, a string) { sawCert, sawAt = c, a })
	if err != nil {
		t.Fatal(err)
	}
	if string(h) != `{"ok":true,"direct":`+strconv.FormatBool(direct)+`}` || sawCert != pin || sawAt != at {
		t.Errorf("hello %s, saw a certificate %v at %q", h, sawCert != "", sawAt)
	}
	e, _ := peer.Seal(k, peer.Out{Kind: "status", From: "machine_a", To: "machine_b", At: 1})
	r, err := tr.Post(at, e, 5*time.Second, pin)
	if err != nil || !strings.HasPrefix(string(r), `{"echo":{"m":`) {
		t.Fatalf("post: %s %v", r, err)
	}
	src := filepath.Join(dir, "code.tar")
	os.WriteFile(src, []byte(strings.Repeat("code", 100_000)), 0o600)
	sum := sha256.Sum256([]byte(strings.Repeat("code", 100_000)))
	r, err = tr.Upload(at, e, src, 5*time.Second, pin)
	if err != nil || !strings.Contains(string(r), hex.EncodeToString(sum[:])) || !strings.Contains(string(r), `"size":400000`) {
		t.Fatalf("upload: %s %v", r, err)
	}
	got := filepath.Join(dir, "got.tar")
	r, err = tr.Download(at, e, got, 5*time.Second, pin)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(got); string(b) != "the outputs" || !strings.Contains(string(r), `"m":`) {
		t.Errorf("download: %q, reply %s", b, r)
	}
	recv.outputs = ""
	if r, err = tr.Download(at, e, got, 5*time.Second, pin); err != nil || string(r) != `{"ok":false,"why":"none"}` {
		t.Errorf("a refusal comes as a plain reply: %s %v", r, err)
	}
}

func TestRoundTripsOverPlainHTTP(t *testing.T) { roundTrips(t, false) }
func TestRoundTripsOverTheDirectPath(t *testing.T) {
	roundTrips(t, true)
}

func TestTheDirectPathNeedsAPinAndPlainNeedsTailscale(t *testing.T) {
	id := identity(t)
	at := "127.0.0.1:" + strconv.Itoa(serve(t, &fakeRecv{}, id, loopback))
	e, _ := peer.Seal(peertest.New(0), peer.Out{Kind: "status", From: "machine_a", To: "machine_b", At: 1})
	direct := peer.NewTransport(loopback, loopback, nil)
	defer direct.Close()
	_, err := direct.Post(at, e, 5*time.Second, "")
	var u *peer.Unreached
	if !errors.As(err, &u) || u.Code != "NO_PIN" || !u.Direct {
		t.Errorf("no pin: %v", err)
	}
	off := peer.NewTransport(loopback, nil, func(string) bool { return false })
	defer off.Close()
	if _, err := off.Post(at, e, 5*time.Second, ""); !errors.As(err, &u) || u.Code != "NOT_CARRIED" {
		t.Errorf("plain off Tailscale: %v", err)
	}
	// A pinned machine is reached over HTTPS pinned to it, even on an address that isn't on the direct path.
	plainOnly := peer.NewTransport(loopback, nil, nil)
	defer plainOnly.Close()
	if r, err := plainOnly.Post(at, e, 5*time.Second, id.DER); err != nil || !strings.HasPrefix(string(r), `{"echo"`) {
		t.Errorf("pinned: %s %v", r, err)
	}
}

func TestTheServerRefusesWhatItShould(t *testing.T) {
	port := serve(t, &fakeRecv{}, nil, func(string) bool { return false })
	base := "http://127.0.0.1:" + strconv.Itoa(port)
	res, err := http.Get(base + "/v1/hello")
	if err != nil || res.StatusCode != 403 {
		t.Fatalf("an address the network doesn't allow: %v %v", res, err)
	}
	res.Body.Close()
	open := "http://127.0.0.1:" + strconv.Itoa(serve(t, &fakeRecv{}, nil, loopback))
	for _, c := range []struct {
		method, path, body string
		status             int
	}{
		{"GET", "/v1", "", 404},
		{"POST", "/v2", "{}", 404},
		{"POST", "/v1", "{", 400},
		{"POST", "/v1/upload", "x", 400},
		{"POST", "/v1", strings.Repeat(" ", peer.BodyMax+1), 413},
	} {
		req, _ := http.NewRequest(c.method, open+c.path, strings.NewReader(c.body))
		res, err := http.DefaultClient.Do(req)
		if err != nil || res.StatusCode != c.status {
			t.Errorf("%s %s: %v %v", c.method, c.path, res.StatusCode, err)
			continue
		}
		res.Body.Close()
	}
}

func TestTheListenerFollowsAddresses(t *testing.T) {
	var lines []string
	var mu sync.Mutex
	want := []string{"127.0.0.1"}
	// Port 0 would be PeerPort: a port free a moment ago instead.
	l := peer.NewListener(&fakeRecv{}, func() []string { mu.Lock(); defer mu.Unlock(); return want }, freePort(t), loopback, func(s string) { lines = append(lines, s) }, nil)
	defer l.Stop()
	l.Sync()
	if l.Port() == 0 || len(lines) != 1 || !strings.HasPrefix(lines[0], "answering other Macs on 127.0.0.1:") {
		t.Fatalf("answering: %v", lines)
	}
	mu.Lock()
	want = nil
	mu.Unlock()
	l.Sync()
	l.Sync()
	if l.Port() == 0 {
		t.Fatal("dropped before DownReads reads in a row lacked it")
	}
	l.Sync()
	if l.Port() != 0 || !strings.Contains(lines[len(lines)-1], "3 checks in a row") {
		t.Fatalf("still answering after %d reads: %v", peer.DownReads, lines)
	}
}

func freePort(t *testing.T) int {
	s, err := peer.Serve(&fakeRecv{}, "127.0.0.1", 0, loopback, nil)
	if err != nil {
		t.Fatal(err)
	}
	p := s.Port
	s.Stop()
	return p
}
