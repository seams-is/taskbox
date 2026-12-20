package peer_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/tls"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/peer"
	"github.com/seams-is/taskbox/go/internal/peer/peertest"
)

// The direct path's key exchange, read off the wire as test/tls-pq.test.ts reads it: a relay keeps the plaintext
// hellos, the groups the client offers and the one the server picks (RFC 8446 4.1.2, 4.1.3, 4.2.7, 4.2.8).

const (
	x25519MLKEM768 = 0x11ec
	x25519         = 0x001d
)

// hello is the first handshake message's type and groups: a ClientHello's supported_groups, or a ServerHello's
// key_share group. ok is false until the whole first record has come.
func hello(b []byte) (typ int, groups []int, ok bool) {
	if len(b) < 5 || len(b) < 5+int(binary.BigEndian.Uint16(b[3:])) {
		return 0, nil, false
	}
	typ = int(b[5])
	i := 9 + 2 + 32
	i += 1 + int(b[i])
	if typ == 1 {
		i += 2 + int(binary.BigEndian.Uint16(b[i:]))
		i += 1 + int(b[i])
	} else {
		i += 3
	}
	end := i + 2 + int(binary.BigEndian.Uint16(b[i:]))
	for i += 2; i < end; i += 4 + int(binary.BigEndian.Uint16(b[i+2:])) {
		ext := binary.BigEndian.Uint16(b[i:])
		if typ == 2 && ext == 0x0033 {
			return typ, []int{int(binary.BigEndian.Uint16(b[i+4:]))}, true
		}
		if typ == 1 && ext == 0x000a {
			n := int(binary.BigEndian.Uint16(b[i+4:]))
			for j := i + 6; j < i+6+n; j += 2 {
				g := int(binary.BigEndian.Uint16(b[j:]))
				if g&0x0f0f != 0x0a0a { // not GREASE (RFC 8701)
					groups = append(groups, g)
				}
			}
			return typ, groups, true
		}
	}
	return typ, []int{}, true
}

type relay struct {
	ln             net.Listener
	mu             sync.Mutex
	client, server []byte
}

func newRelay(t *testing.T, port int) *relay {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	r := &relay{ln: ln}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			s, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(port))
			if err != nil {
				c.Close()
				continue
			}
			pipe := func(from, to net.Conn, keep *[]byte) {
				buf := make([]byte, 32*1024)
				for {
					n, err := from.Read(buf)
					if n > 0 {
						r.mu.Lock()
						if len(*keep) < 1<<16 {
							*keep = append(*keep, buf[:n]...)
						}
						r.mu.Unlock()
						to.Write(buf[:n])
					}
					if err != nil {
						to.Close()
						from.Close()
						return
					}
				}
			}
			go pipe(c, s, &r.client)
			go pipe(s, c, &r.server)
		}
	}()
	t.Cleanup(func() { ln.Close() })
	return r
}

func (r *relay) port() int { return r.ln.Addr().(*net.TCPAddr).Port }

func (r *relay) seen() (offered, picked []int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, offered, _ = hello(r.client)
	_, picked, _ = hello(r.server)
	return
}

func identity(t *testing.T) *peer.Identity {
	id, err := peer.MakeIdentity(time.Now().UnixMilli(), nil)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

// listen serves "hi" over the direct path's TLS on loopback.
func listen(t *testing.T, id *peer.Identity) int {
	ln, err := tls.Listen("tcp", "127.0.0.1:0", peer.ServerConfig(id))
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "hi") })}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })
	return ln.Addr().(*net.TCPAddr).Port
}

func same(a, b []int) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestPinnedClientAndListenerUseOnlyX25519MLKEM768(t *testing.T) {
	if peer.Group != x25519MLKEM768 {
		t.Fatalf("Group is %d, not X25519MLKEM768 (0x11ec)", peer.Group)
	}
	id := identity(t)
	r := newRelay(t, listen(t, id))
	var p peer.Pinned
	defer p.Close()
	res, err := p.Client(id.DER).Get("https://127.0.0.1:" + strconv.Itoa(r.port()) + "/")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if string(b) != "hi" {
		t.Fatalf("got %q", b)
	}
	if offered, picked := r.seen(); !same(offered, []int{x25519MLKEM768}) || !same(picked, []int{x25519MLKEM768}) {
		t.Errorf("offered %x, picked %x: want only X25519MLKEM768 both ways", offered, picked)
	}
}

func TestPeekOffersOnlyX25519MLKEM768(t *testing.T) {
	id := identity(t)
	r := newRelay(t, listen(t, id))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	der, err := peer.Peek(ctx, "127.0.0.1", r.port())
	if err != nil || der != id.DER {
		t.Fatalf("peek: %v (same cert: %v)", err, der == id.DER)
	}
	if offered, picked := r.seen(); !same(offered, []int{x25519MLKEM768}) || !same(picked, []int{x25519MLKEM768}) {
		t.Errorf("offered %x, picked %x", offered, picked)
	}
}

func handshake(port int, cfg *tls.Config) error {
	cfg.InsecureSkipVerify = true
	c, err := tls.Dial("tcp", "127.0.0.1:"+strconv.Itoa(port), cfg)
	if err != nil {
		return err
	}
	return c.Close()
}

func TestTheListenerRefusesClassicalAndOlderClients(t *testing.T) {
	port := listen(t, identity(t))
	if err := handshake(port, &tls.Config{CurvePreferences: []tls.CurveID{tls.X25519}}); err == nil {
		t.Error("took a client offering only X25519")
	}
	if err := handshake(port, &tls.Config{MaxVersion: tls.VersionTLS12}); err == nil {
		t.Error("took TLS 1.2")
	}
	// The same listener takes a hybrid offer: the refusals are the group and version, not the client.
	if err := handshake(port, &tls.Config{CurvePreferences: []tls.CurveID{tls.X25519MLKEM768}}); err != nil {
		t.Errorf("refused a hybrid offer: %v", err)
	}
}

func TestTheClientRefusesAClassicalServer(t *testing.T) {
	id := identity(t)
	cfg := peer.ServerConfig(id).Clone()
	cfg.CurvePreferences = []tls.CurveID{tls.X25519}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { c.(*tls.Conn).Handshake(); c.Close() }()
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := peer.Peek(ctx, "127.0.0.1", ln.Addr().(*net.TCPAddr).Port); err == nil {
		t.Error("peek took a server that picks only X25519")
	}
}

func TestThePinnedClientTakesOnlyThePinnedCertificate(t *testing.T) {
	id, other := identity(t), identity(t)
	port := listen(t, id)
	var p peer.Pinned
	defer p.Close()
	if _, err := p.Client(other.DER).Get("https://127.0.0.1:" + strconv.Itoa(port) + "/"); err == nil {
		t.Fatal("a client pinned to another certificate went through")
	}
	// A second certificate for the same key is another certificate too.
	key, _ := tlsKey(t, id)
	again, err := peer.MakeIdentity(time.Now().UnixMilli(), key)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.Client(again.DER).Get("https://127.0.0.1:" + strconv.Itoa(port) + "/"); err == nil {
		t.Fatal("a client pinned to another certificate for the same key went through")
	}
}

func TestIdentityFile(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "key", peer.TLSFile)
	made, err := peer.LoadIdentity(file, time.Now().UnixMilli())
	if err != nil {
		t.Fatal(err)
	}
	st, _ := os.Stat(file)
	dst, _ := os.Stat(filepath.Dir(file))
	if st.Mode().Perm() != 0o600 || dst.Mode().Perm() != 0o700 {
		t.Errorf("modes %v %v", st.Mode(), dst.Mode())
	}
	again, err := peer.LoadIdentity(file, time.Now().UnixMilli())
	if err != nil || again.DER != made.DER {
		t.Fatalf("read back: %v", err)
	}
	// A damaged file is reported, never replaced: peers pinned its certificate.
	os.WriteFile(file, []byte("garbage"), 0o600)
	_, err = peer.LoadIdentity(file, time.Now().UnixMilli())
	var u *peer.Unreadable
	if !errors.As(err, &u) {
		t.Fatalf("damaged: %v", err)
	}
	if b, _ := os.ReadFile(file); string(b) != "garbage" {
		t.Error("the damaged file was replaced")
	}
	// A key and a certificate that aren't one pair are damage too.
	other := identity(t)
	os.WriteFile(file, []byte(made.Key+other.Cert), 0o600)
	if _, err := peer.LoadIdentity(file, time.Now().UnixMilli()); !errors.As(err, &u) {
		t.Errorf("mismatched pair: %v", err)
	}
}

func TestStatement(t *testing.T) {
	k := peertest.New(0)
	id := identity(t)
	machine := engine.MachineID(k.Key())
	st, err := peer.StatementOf(k, machine, id.DER, 1)
	if err != nil {
		t.Fatal(err)
	}
	raw := json.RawMessage(js.Marshal(st))
	if peer.BoundKey(raw, machine, id.DER) != k.Key() {
		t.Fatal("the statement didn't bind its own certificate")
	}
	if peer.StatedCert(raw) != id.DER {
		t.Error("StatedCert isn't the certificate named")
	}
	if peer.BoundKey(raw, engine.MachineID(peertest.New(0).Key()), id.DER) != "" || peer.BoundKey(raw, machine, identity(t).DER) != "" {
		t.Error("bound another machine or certificate")
	}
	// Signed as a message, not under the TLS namespace: no binding.
	bad := peer.Statement{M: st.M, S: mustSign(k, st.M)}
	if peer.BoundKey(js.Marshal(bad), machine, id.DER) != "" {
		t.Error("a signature under taskbox-peer bound a certificate")
	}
	for _, junk := range []string{`null`, `3`, `{"m":1,"s":""}`, `{"m":"{","s":""}`} {
		if peer.BoundKey(json.RawMessage(junk), machine, id.DER) != "" || peer.StatedCert(json.RawMessage(junk)) != "" {
			t.Errorf("%s bound something", junk)
		}
	}
}

// tlsKey is an identity's private key, parsed back.
func tlsKey(t *testing.T, id *peer.Identity) (*ecdsaKey, error) {
	pair, err := tls.X509KeyPair([]byte(id.Cert), []byte(id.Key))
	if err != nil {
		t.Fatal(err)
	}
	k, _ := pair.PrivateKey.(*ecdsaKey)
	return k, nil
}

type ecdsaKey = ecdsa.PrivateKey
