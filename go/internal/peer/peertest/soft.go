// Package peertest is a device key held in memory, for tests and the CI interop program only (go/cmd/peertest): it
// signs as the Secure Enclave key does, in OpenSSH's SSHSIG format around an sk-ecdsa-sha2-nistp256@openssh.com
// signature (PROTOCOL.sshsig, PROTOCOL.u2f), as test/shell-kit.ts testKey does. The shipped binary never imports it.
package peertest

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/binary"
	"strings"

	"github.com/seams-is/taskbox/go/internal/peer"
)

// Key is an in-memory security key. Flags are the signature's flags (1: present, 4: verified).
type Key struct {
	Priv  *ecdsa.PrivateKey
	Blob  []byte
	App   string
	Flags byte
}

func str(b []byte) []byte {
	out := make([]byte, 4, 4+len(b))
	binary.BigEndian.PutUint32(out, uint32(len(b)))
	return append(out, b...)
}

func mpint(b []byte) []byte {
	i := 0
	for i < len(b)-1 && b[i] == 0 {
		i++
	}
	v := b[i:]
	if v[0]&0x80 != 0 {
		v = append([]byte{0}, v...)
	}
	return str(v)
}

// New makes one with application "ssh:".
func New(flags byte) *Key {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	return of(priv, flags)
}

// FromSeed is the key a seed gives, the same every time: its private scalar is SHA-256 of the seed.
func FromSeed(seed string, flags byte) *Key {
	d := sha256.Sum256([]byte(seed))
	priv, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), d[:])
	if err != nil {
		panic(err)
	}
	return of(priv, flags)
}

func of(priv *ecdsa.PrivateKey, flags byte) *Key {
	q, err := priv.PublicKey.Bytes()
	if err != nil {
		panic(err)
	}
	app := "ssh:"
	blob := bytes.Join([][]byte{str([]byte(peer.SK)), str([]byte("nistp256")), str(q), str([]byte(app))}, nil)
	return &Key{Priv: priv, Blob: blob, App: app, Flags: flags}
}

// Key is its key line.
func (k *Key) Key() string { return peer.SK + " " + base64.StdEncoding.EncodeToString(k.Blob) }

// Sign signs message under namespace ("" is peer.PeerNS), with sha512 as ssh-keygen does.
func (k *Key) Sign(message, namespace string) (string, error) {
	if namespace == "" {
		namespace = peer.PeerNS
	}
	return k.SignBytes([]byte(message), namespace), nil
}

// SignBytes is Sign for bytes.
func (k *Key) SignBytes(message []byte, namespace string) string {
	d := sha512.Sum512(message)
	signed := bytes.Join([][]byte{[]byte("SSHSIG"), str([]byte(namespace)), str(nil), str([]byte("sha512")), str(d[:])}, nil)
	counter := []byte{0, 0, 0, 1}
	app := sha256.Sum256([]byte(k.App))
	sh := sha256.Sum256(signed)
	sk := bytes.Join([][]byte{app[:], {k.Flags}, counter, sh[:]}, nil)
	h := sha256.Sum256(sk)
	r, s, err := ecdsa.Sign(rand.Reader, k.Priv, h[:])
	if err != nil {
		panic(err)
	}
	rb, sb := make([]byte, 32), make([]byte, 32)
	r.FillBytes(rb)
	s.FillBytes(sb)
	sig := bytes.Join([][]byte{str([]byte(peer.SK)), str(append(mpint(rb), mpint(sb)...)), {k.Flags}, counter}, nil)
	body := bytes.Join([][]byte{[]byte("SSHSIG"), {0, 0, 0, 1}, str(k.Blob), str([]byte(namespace)), str(nil), str([]byte("sha512")), str(sig)}, nil)
	b64 := base64.StdEncoding.EncodeToString(body)
	var lines []string
	for len(b64) > 70 {
		lines = append(lines, b64[:70])
		b64 = b64[70:]
	}
	lines = append(lines, b64)
	return "-----BEGIN SSH SIGNATURE-----\n" + strings.Join(lines, "\n") + "\n-----END SSH SIGNATURE-----\n"
}
