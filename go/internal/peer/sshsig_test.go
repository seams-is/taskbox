package peer_test

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"os"
	"strings"
	"testing"

	"github.com/seams-is/taskbox/go/internal/peer"
	"github.com/seams-is/taskbox/go/internal/peer/peertest"
)

// test/shell-sshsig.test.ts, ported: the key's shape, the in-process check, and sc_auth's hashes.

func str(b []byte) []byte {
	out := make([]byte, 4, 4+len(b))
	binary.BigEndian.PutUint32(out, uint32(len(b)))
	return append(out, b...)
}

func cat(parts ...[]byte) []byte { return bytes.Join(parts, nil) }

func point() []byte {
	k, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	q, _ := k.PublicKey.Bytes()
	return q
}

func b64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

func skEcdsa(q []byte, app string) string {
	return peer.SK + " " + b64(cat(str([]byte(peer.SK)), str([]byte("nistp256")), str(q), str([]byte(app))))
}

func TestSkKeyProblem(t *testing.T) {
	a := skEcdsa(point(), "ssh:")
	b := skEcdsa(point(), "ssh:")
	seven := append([]byte{4}, bytes.Repeat([]byte{7}, 64)...)
	for _, k := range []string{a, skEcdsa(seven, "ssh:")} {
		if why := peer.SkKeyProblem(k); why != "" {
			t.Errorf("refused %q: %s", k, why)
		}
	}
	typ, blobText, _ := strings.Cut(a, " ")
	blob, _ := base64.StdEncoding.DecodeString(blobText)
	plain := "ecdsa-sha2-nistp256 " + b64(cat(str([]byte("ecdsa-sha2-nistp256")), str([]byte("nistp256")), str(point())))
	skEd := func(pk []byte) string {
		return "sk-ssh-ed25519@openssh.com " + b64(cat(str([]byte("sk-ssh-ed25519@openssh.com")), str(pk), str([]byte("ssh:"))))
	}
	refused := map[string]any{
		"nothing":            nil,
		"a plain P-256 key":  plain,
		"an ed25519 sk key":  skEd(bytes.Repeat([]byte{9}, 32)),
		"a number":           3.0,
		"a comment":          a + " pat@mac",
		"two spaces":         typ + "  " + blobText,
		"a newline":          a + "\n",
		"a second line":      a + "\n" + b,
		"not base64":         typ + " " + blobText[:len(blobText)-2] + "!!",
		"type and blob":      peer.SK + " " + strings.Split(plain, " ")[1],
		"a cut blob":         typ + " " + b64(blob[:len(blob)-4]),
		"bytes after":        typ + " " + b64(append(append([]byte{}, blob...), 0, 0, 0, 0)),
		"another curve":      typ + " " + b64(cat(str([]byte(typ)), str([]byte("nistp384")), str(append([]byte{4}, make([]byte, 64)...)))),
		"a compressed point": typ + " " + b64(cat(str([]byte(typ)), str([]byte("nistp256")), str(append([]byte{2}, make([]byte, 32)...)))),
		"no application":     typ + " " + b64(cat(str([]byte(typ)), str([]byte("nistp256")), str(append([]byte{4}, make([]byte, 64)...)))),
		"not ssh's app":      skEcdsa(seven, "web:x"),
		"a length past":      typ + " " + b64(cat([]byte{0xff, 0xff, 0xff, 0xff}, []byte(typ))),
		"a very long line":   typ + " " + strings.Repeat("A", 2000),
	}
	for what, k := range refused {
		if why := peer.SkKeyProblem(k); !strings.HasPrefix(why, "not one ssh public key line") {
			t.Errorf("%s: took it (%q)", what, why)
		}
	}
}

func TestSignsInProcess(t *testing.T) {
	owner, stranger := peertest.New(0x05), peertest.New(0x05)
	msg := []byte("the bytes the owner signed")
	good := owner.SignBytes(msg, peer.PeerNS)
	check := func(want bool, key string, m []byte, sig, ns string, presence bool) {
		t.Helper()
		if got := peer.SignsInProcess(key, m, sig, ns, presence); got != want {
			t.Errorf("SignsInProcess = %v, want %v", got, want)
		}
	}
	check(true, owner.Key(), msg, good, peer.PeerNS, true)
	check(false, owner.Key(), append(append([]byte{}, msg...), '!'), good, peer.PeerNS, true)
	check(false, stranger.Key(), msg, good, peer.PeerNS, true)
	check(false, owner.Key(), msg, owner.SignBytes(msg, "taskbox-release"), peer.PeerNS, true)
	verified := &peertest.Key{Priv: owner.Priv, Blob: owner.Blob, App: owner.App, Flags: 0x04}
	check(false, owner.Key(), msg, verified.SignBytes(msg, peer.PeerNS), peer.PeerNS, true)
	check(true, owner.Key(), msg, verified.SignBytes(msg, peer.PeerNS), peer.PeerNS, false)
	check(false, owner.Key(), msg, "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n", peer.PeerNS, true)
	if f, ok := peer.SkFlags(good, peer.PeerNS); !ok || f != 0x05 {
		t.Errorf("SkFlags = %d %v", f, ok)
	}
	if peer.SignatureKey(good) != strings.Split(owner.Key(), " ")[1] {
		t.Error("SignatureKey isn't the signer's")
	}
}

// The real Secure Enclave signature the TypeScript tests check against ssh-keygen.
func TestARealSecureEnclaveSignature(t *testing.T) {
	read := func(n string) []byte {
		b, err := os.ReadFile("../../../test/fixtures/se-signature/" + n)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	key := strings.TrimSpace(string(read("key.pub")))
	message, sig := read("message.txt"), string(read("message.txt.sig"))
	if !peer.SignsInProcess(key, message, sig, "taskbox-release", true) {
		t.Fatal("the real signature didn't check")
	}
	if peer.SignsInProcess(key, append(append([]byte{}, message...), 'x'), sig, "taskbox-release", true) {
		t.Error("other bytes checked")
	}
	if peer.SignsInProcess(key, message, sig, peer.PeerNS, true) {
		t.Error("another namespace checked")
	}
}

func TestScAuthHashes(t *testing.T) {
	k := peertest.New(0)
	q, _ := k.Priv.PublicKey.Bytes()
	h := sha1.Sum(q)
	hash := strings.ToUpper(hex.EncodeToString(h[:]))
	if got := peer.PointHash(k.Key()); got != hash {
		t.Fatalf("PointHash = %s, want %s", got, hash)
	}
	out := "Key Type  Public Key Hash  Label\nec-256  " + hash + "  taskbox-device\ny " + strings.ToLower(hash) + " other\nz " + strings.Repeat("B", 40) + " taskbox-device " + strings.Repeat("C", 40) + "\n"
	if got := peer.LabelHashes(out, "taskbox-device"); len(got) != 1 || got[0] != hash {
		t.Errorf("LabelHashes = %v", got)
	}
}

func TestScreenLocked(t *testing.T) {
	line := func(locked bool) string {
		l := `"IOConsoleUsers" = ({"kCGSSessionUserIDKey"=501,"kCGSSessionUserNameKey"="pat {x}"`
		if locked {
			l += `,"CGSSessionScreenIsLocked"=Yes`
		}
		return l + `},{"kCGSSessionUserIDKey"=502,"kCGSSessionUserNameKey"="sam"})`
	}
	if !peer.ScreenLocked(line(true), 501) || peer.ScreenLocked(line(false), 501) || peer.ScreenLocked(line(true), 502) || peer.ScreenLocked(line(true), 50) || peer.ScreenLocked("", 501) {
		t.Error("the lock wasn't read from this user's session only")
	}
}
