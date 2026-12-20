// peertest is the Go half of test/go-peer.test.ts, built in CI only and never shipped: it lets the TypeScript tests
// put the Go peer code (go/internal/peer) on the other end of the protocol, both ways. It signs with an in-memory
// key (peertest.Key), never a Secure Enclave key.
//
//	peertest serve [--tls]        answer on 127.0.0.1: print {port, der, key, machine}, then serve until stdin closes
//	peertest dial ADDRESS [DER]    hello, post, upload and download to a TypeScript listener; print what came back
//	peertest open ME NOW KEY       open the envelope on stdin; print what it says
//	peertest seal TO [DER]         print an envelope sealed here, and a TLS statement for DER
//	peertest bound MACHINE DER     print the key the statement on stdin binds to DER, or ""
//	peertest code KA NA KB NB      print the pairing code and the commit of KA and NA
//	peertest key                   print its key
//
// The key it trusts for the other side is PEERTEST_TRUST; serve and dial read the other's machine id from it. Its
// own key is new each run, or the one PEERTEST_SEED gives.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/peer"
	"github.com/seams-is/taskbox/go/internal/peer/peertest"
)

func now() int64 { return time.Now().UnixMilli() }

func emit(v any) { os.Stdout.Write(append(js.Marshal(v), '\n')) }

func fail(why string) {
	fmt.Fprintln(os.Stderr, "peertest:", why)
	os.Exit(1)
}

func main() {
	a := os.Args[1:]
	if len(a) == 0 {
		fail("usage: see go/cmd/peertest/main.go")
	}
	trust := os.Getenv("PEERTEST_TRUST")
	k := peertest.New(0)
	if seed := os.Getenv("PEERTEST_SEED"); seed != "" {
		k = peertest.FromSeed(seed, 0)
	}
	me := engine.MachineID(k.Key())
	switch a[0] {
	case "serve":
		var id *peer.Identity
		if len(a) > 1 && a[1] == "--tls" {
			var err error
			if id, err = peer.MakeIdentity(now(), nil); err != nil {
				fail(err.Error())
			}
		}
		r := &recv{k: k, me: me, trust: trust, id: id, dir: os.TempDir()}
		s, err := peer.Serve(r, "127.0.0.1", 0, func(ip string) bool { return ip == "127.0.0.1" }, id)
		if err != nil {
			fail(err.Error())
		}
		der := ""
		if id != nil {
			der = id.DER
		}
		emit(js.Obj{{K: "port", V: s.Port}, {K: "der", V: der}, {K: "key", V: k.Key()}, {K: "machine", V: me}})
		io.Copy(io.Discard, os.Stdin)
		s.Stop()
	case "dial":
		if len(a) < 2 {
			fail("dial ADDRESS [DER]")
		}
		dial(k, me, trust, a[1], len(a) > 2 && a[2] != "")
	case "open":
		if len(a) != 4 {
			fail("open ME NOW KEY")
		}
		at, _ := strconv.ParseInt(a[2], 10, 64)
		raw, _ := io.ReadAll(os.Stdin)
		o := peer.Open(raw, a[1], at, func(peer.Message) string { return a[3] }, nil)
		emit(js.Obj{{K: "ok", V: o.OK}, {K: "code", V: o.Code}, {K: "kind", V: o.M.Kind}, {K: "from", V: o.M.From}, {K: "body", V: body(o.M.Body)}})
	case "seal":
		if len(a) < 2 {
			fail("seal TO [DER]")
		}
		e, err := peer.Seal(k, peer.Out{Kind: "status", From: me, To: a[1], At: now(), Body: js.Obj{{K: "from", V: "go"}, {K: "text", V: "héllo ✓ <&>"}}})
		if err != nil {
			fail(err.Error())
		}
		out := js.Obj{{K: "key", V: k.Key()}, {K: "machine", V: me}, {K: "envelope", V: e}}
		if len(a) > 2 {
			st, _ := peer.StatementOf(k, me, a[2], now())
			out = append(out, js.KV{K: "statement", V: st})
		}
		emit(out)
	case "bound":
		if len(a) != 3 {
			fail("bound MACHINE DER")
		}
		raw, _ := io.ReadAll(os.Stdin)
		emit(js.Obj{{K: "key", V: peer.BoundKey(raw, a[1], a[2])}, {K: "cert", V: peer.StatedCert(raw)}})
	case "key":
		emit(js.Obj{{K: "key", V: k.Key()}, {K: "machine", V: me}})
	case "code":
		if len(a) != 5 {
			fail("code KA NA KB NB")
		}
		emit(js.Obj{{K: "code", V: peer.Code(peer.Side{Key: a[1], Nonce: a[2]}, peer.Side{Key: a[3], Nonce: a[4]})}, {K: "commit", V: peer.Commit(a[1], a[2])}})
	default:
		fail("unknown command " + a[0])
	}
}

func body(b json.RawMessage) any {
	if len(b) == 0 {
		return nil
	}
	return b
}

// recv answers as a background process would, with envelopes it opens and replies it seals.
type recv struct {
	k     *peertest.Key
	me    string
	trust string
	id    *peer.Identity
	dir   string
}

func (r *recv) keyOf(peer.Message) string { return r.trust }

func (r *recv) reply(to, re string, b js.Obj) any {
	e, err := peer.Seal(r.k, peer.Out{Kind: "reply", From: r.me, To: to, At: now(), Re: re, Body: b})
	if err != nil {
		return js.Obj{{K: "ok", V: false}, {K: "why", V: err.Error()}}
	}
	return e
}

func refusal(o peer.Opened) any {
	return js.Obj{{K: "ok", V: false}, {K: "why", V: o.Why}, {K: "code", V: o.Code}}
}

func (r *recv) Hello(direct bool) any {
	h := js.Obj{{K: "ok", V: true}, {K: "machine", V: r.me}, {K: "key", V: r.k.Key()}, {K: "direct", V: direct}}
	if r.id != nil {
		st, _ := peer.StatementOf(r.k, r.me, r.id.DER, now())
		h = append(h, js.KV{K: "statement", V: st})
	}
	return h
}

func (r *recv) Receive(b json.RawMessage, from string) any {
	o := peer.Open(b, r.me, now(), r.keyOf, nil)
	if !o.OK {
		return refusal(o)
	}
	return r.reply(o.M.From, o.M.ID, js.Obj{{K: "ok", V: true}, {K: "kind", V: o.M.Kind}, {K: "body", V: o.M.Body}})
}

func (r *recv) ReceiveUpload(e json.RawMessage, b io.Reader) any {
	o := peer.Open(e, r.me, now(), r.keyOf, nil)
	if !o.OK {
		return refusal(o)
	}
	h := sha256.New()
	n, err := io.Copy(h, b)
	if err != nil {
		return js.Obj{{K: "ok", V: false}, {K: "why", V: err.Error()}}
	}
	return r.reply(o.M.From, o.M.ID, js.Obj{{K: "ok", V: true}, {K: "size", V: n}, {K: "sha256", V: hex.EncodeToString(h.Sum(nil))}})
}

func (r *recv) ReceiveDownload(b json.RawMessage) (any, string) {
	o := peer.Open(b, r.me, now(), r.keyOf, nil)
	if !o.OK {
		return refusal(o), ""
	}
	f := filepath.Join(r.dir, "peertest-outputs-"+o.M.ID)
	if err := os.WriteFile(f, []byte("outputs from Go"), 0o600); err != nil {
		return js.Obj{{K: "ok", V: false}, {K: "why", V: err.Error()}}, ""
	}
	return r.reply(o.M.From, o.M.ID, js.Obj{{K: "ok", V: true}}), f
}

// dial does what a Go Mac does to a TypeScript one: hello (on the direct path, first contact reads the
// certificate and pins it), then a signed post, an upload and a download, each reply opened with PEERTEST_TRUST.
func dial(k *peertest.Key, me, trust, address string, direct bool) {
	loop := func(ip string) bool { return ip == "127.0.0.1" }
	tlsOn := func(string) bool { return false }
	if direct {
		tlsOn = loop
	}
	t := peer.NewTransport(loop, tlsOn, nil)
	defer t.Close()
	to := engine.MachineID(trust)
	out := js.Obj{{K: "key", V: k.Key()}, {K: "machine", V: me}}
	var pin, at string
	h, err := t.Hello(address, 10*time.Second, func(c, w string) { pin, at = c, w })
	if err != nil {
		fail("hello: " + err.Error())
	}
	out = append(out, js.KV{K: "hello", V: h}, js.KV{K: "saw", V: js.Obj{{K: "cert", V: pin}, {K: "at", V: at}}})
	var hello struct {
		Statement json.RawMessage `json:"statement"`
	}
	json.Unmarshal(h, &hello)
	if direct {
		out = append(out, js.KV{K: "bound", V: peer.BoundKey(hello.Statement, to, pin)})
	}
	opened := func(raw json.RawMessage) any {
		o := peer.Open(raw, me, now(), func(peer.Message) string { return trust }, nil)
		return js.Obj{{K: "ok", V: o.OK}, {K: "code", V: o.Code}, {K: "kind", V: o.M.Kind}, {K: "body", V: body(o.M.Body)}}
	}
	seal := func(kind string, b js.Obj) peer.Envelope {
		e, err := peer.Seal(k, peer.Out{Kind: kind, From: me, To: to, At: now(), Body: b})
		if err != nil {
			fail(err.Error())
		}
		return e
	}
	r, err := t.Post(address, seal("status", js.Obj{{K: "from", V: "go"}}), 10*time.Second, pin)
	if err != nil {
		fail("post: " + err.Error())
	}
	out = append(out, js.KV{K: "post", V: opened(r)})
	dir, _ := os.MkdirTemp("", "peertest-")
	defer os.RemoveAll(dir)
	src := filepath.Join(dir, "code.tar")
	data := make([]byte, 3<<20)
	for i := range data {
		data[i] = byte(i * 7)
	}
	os.WriteFile(src, data, 0o600)
	sum := sha256.Sum256(data)
	r, err = t.Upload(address, seal("upload", js.Obj{{K: "size", V: len(data)}, {K: "sha256", V: hex.EncodeToString(sum[:])}}), src, 30*time.Second, pin)
	if err != nil {
		fail("upload: " + err.Error())
	}
	out = append(out, js.KV{K: "upload", V: opened(r)}, js.KV{K: "sent", V: hex.EncodeToString(sum[:])})
	got := filepath.Join(dir, "got.tar")
	r, err = t.Download(address, seal("outputs", js.Obj{{K: "id", V: "job-1"}}), got, 30*time.Second, pin)
	if err != nil {
		fail("download: " + err.Error())
	}
	b, _ := os.ReadFile(got)
	out = append(out, js.KV{K: "download", V: opened(r)}, js.KV{K: "bytes", V: string(b)})
	emit(out)
}
