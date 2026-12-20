package peer_test

import (
	"regexp"
	"testing"

	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/peer"
	"github.com/seams-is/taskbox/go/internal/peer/peertest"
)

// test/shell-wire.test.ts's signatures, messages and pairing code, ported.

func TestVerify(t *testing.T) {
	k := peertest.New(0)
	sig, _ := k.Sign("hello", "")
	if !peer.Verify(k.Key(), "hello", sig) || peer.Verify(k.Key(), "hellO", sig) || peer.Verify(peertest.New(0).Key(), "hello", sig) {
		t.Error("a device key's signature must verify only over its own bytes and key")
	}
}

func seal(t *testing.T, k peer.DeviceKey, o peer.Out) []byte {
	t.Helper()
	e, err := peer.Seal(k, o)
	if err != nil {
		t.Fatal(err)
	}
	return js.Marshal(e)
}

func TestOpen(t *testing.T) {
	const now = int64(1_800_000_000_000)
	k := peertest.New(0)
	me := engine.MachineID(peertest.New(0).Key())
	other := engine.MachineID(peertest.New(0).Key())
	from := engine.MachineID(k.Key())
	keyOf := func(peer.Message) string { return k.Key() }
	e := seal(t, k, peer.Out{Kind: "status", From: from, To: me, At: now})
	named := seal(t, k, peer.Out{Kind: "status", From: other, To: me, At: now})
	cases := []struct {
		what string
		raw  []byte
		to   string
		at   int64
		key  func(peer.Message) string
		code string
	}{
		{"a message for this Mac, in time, signed by its sender", e, me, now, keyOf, ""},
		{"another name for the key that signs", named, me, now, keyOf, "untrusted-key"},
		{"sent to another Mac", e, other, now, keyOf, "not-for-here"},
		{"older than 5 min", e, me, now + engine.SKEW_MS + 1, keyOf, "clock"},
		{"from a Mac not paired", e, me, now, func(peer.Message) string { return "" }, "not-paired"},
		{"signed by another key", e, me, now, func(peer.Message) string { return peertest.New(0).Key() }, "untrusted-key"},
		{"an empty message", []byte(`{"m":"{}","s":""}`), me, now, keyOf, "not-for-here"},
		{"not an envelope", []byte(`[1]`), me, now, keyOf, "not-taskbox"},
		{"m that isn't JSON", []byte(`{"m":"{","s":""}`), me, now, keyOf, "not-taskbox"},
		{"m that is a number", []byte(`{"m":"3","s":""}`), me, now, keyOf, "not-for-here"},
		{"at as a string", []byte(`{"m":"{\"v\":1,\"kind\":\"status\",\"from\":\"` + from + `\",\"to\":\"` + me + `\",\"at\":\"1\",\"id\":\"00000000000000000000000000000000\",\"body\":{}}","s":""}`), me, now, keyOf, "not-for-here"},
		{"an unknown kind", seal(t, k, peer.Out{Kind: "steal", From: from, To: me, At: now}), me, now, keyOf, "not-for-here"},
	}
	for _, c := range cases {
		o := peer.Open(c.raw, c.to, c.at, c.key, nil)
		if o.OK != (c.code == "") || o.Code != c.code {
			t.Errorf("%s: ok %v code %q (%s), want code %q", c.what, o.OK, o.Code, o.Why, c.code)
		}
	}
	o := peer.Open(e, me, now, keyOf, nil)
	if o.M.Kind != "status" || o.M.From != from || string(o.M.Body) != "{}" || o.Key != k.Key() {
		t.Errorf("opened %+v", o)
	}
	if peer.SignedBy(peer.Envelope{M: "x", S: mustSign(k, "x")}) != k.Key() {
		t.Error("SignedBy isn't the signer's key")
	}
}

func mustSign(k *peertest.Key, m string) string {
	s, _ := k.Sign(m, "")
	return s
}

func TestPairingCode(t *testing.T) {
	a, b := peer.Side{Key: "key-a", Nonce: "n1"}, peer.Side{Key: "key-b", Nonce: "n2"}
	if !regexp.MustCompile(`^\d{6}$`).MatchString(peer.Code(a, b)) || peer.Code(a, b) != peer.Code(b, a) {
		t.Error("six digits, the same from either side")
	}
	if peer.Code(peer.Side{Key: "key-m", Nonce: "n1"}, b) == peer.Code(a, b) || peer.Code(a, peer.Side{Key: "key-b", Nonce: "n3"}) == peer.Code(a, b) {
		t.Error("another key or nonce must give another code")
	}
	if peer.Commit("key-a", "n1") != peer.Commit("key-a", "n1") || peer.Commit("key-a", "n1") == peer.Commit("key-a", "n2") || peer.Commit("key-a", "n1") == peer.Commit("key-b", "n1") {
		t.Error("the commit binds key and nonce")
	}
}

func TestSeen(t *testing.T) {
	s := peer.NewSeen(2)
	if s.Fresh("a", 0) != "fresh" || s.Fresh("a", 1) != "used" || s.Fresh("b", 2) != "fresh" || s.Fresh("c", 3) != "full" {
		t.Fatal("fresh, used, then full past max")
	}
	if s.Fresh("c", 2*engine.SKEW_MS+1) != "fresh" || s.Size() != 2 {
		t.Errorf("aged ids go: size %d", s.Size())
	}
}
