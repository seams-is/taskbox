// Package peer is what Macs say to each other, ported from src/shell: a security key's SSH signatures
// (sshsig.ts), the device key that signs every message (keys.ts), the signed messages themselves (wire.ts), the
// direct path's post-quantum TLS (tls.ts) and the HTTP between Macs (net.ts). It speaks the TypeScript build's
// protocol byte for byte, so a Mac on either build pairs with and reads a Mac on the other.
package peer

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"hash"
	"math/big"
	"regexp"
	"strings"

	"github.com/seams-is/taskbox/go/internal/copy"
)

// SK is the type of a security key's P-256 key line, which the Secure Enclave key is to OpenSSH.
const SK = "sk-ecdsa-sha2-nistp256@openssh.com"

// Sshsig is a signature as PROTOCOL.sshsig and PROTOCOL.u2f lay it out (sshsig.ts Sshsig).
type Sshsig struct {
	Blob      []byte // as a key line's second field decodes
	Namespace string
	Reserved  []byte
	Alg       string // sha256 or sha512 over the message
	ECDSA     []byte // r and s as mpints
	Flags     byte   // 1: the user was present; 4: verified
	Counter   []byte // 4 bytes
}

var errShort = errors.New("short")

// reader takes SSH wire fields off the front of b.
type reader struct {
	b   []byte
	off int
}

func (r *reader) take(n int) ([]byte, error) {
	if n < 0 || r.off+n > len(r.b) {
		return nil, errShort
	}
	v := r.b[r.off : r.off+n]
	r.off += n
	return v, nil
}

func (r *reader) str() ([]byte, error) {
	n, err := r.take(4)
	if err != nil {
		return nil, err
	}
	l := binary.BigEndian.Uint32(n)
	if uint64(l) > uint64(len(r.b)-r.off) {
		return nil, errShort
	}
	return r.take(int(l))
}

func (r *reader) done() bool { return r.off == len(r.b) }

// RS is r and s, each 32 bytes, from an SSH ecdsa signature's two mpints; ok is false when they don't fit.
func RS(sig []byte) (r, s []byte, ok bool) {
	rd := &reader{b: sig}
	fixed := func() ([]byte, bool) {
		v, err := rd.str()
		if err != nil {
			return nil, false
		}
		i := 0
		for i < len(v)-1 && v[i] == 0 {
			i++
		}
		t := v[i:]
		if len(t) > 32 {
			return nil, false
		}
		return append(make([]byte, 32-len(t)), t...), true
	}
	r, ok = fixed()
	if !ok {
		return nil, nil, false
	}
	s, ok = fixed()
	if !ok || !rd.done() {
		return nil, nil, false
	}
	return r, s, true
}

var armourRe = regexp.MustCompile(`^-----BEGIN SSH SIGNATURE-----\n([A-Za-z0-9+/=\n]+)-----END SSH SIGNATURE-----\n?$`)

// ParseSshsig reads an armoured security-key signature; nil for anything else.
func ParseSshsig(armoured string) *Sshsig {
	m := armourRe.FindStringSubmatch(armoured)
	if m == nil {
		return nil
	}
	raw, err := base64.StdEncoding.DecodeString(strings.ReplaceAll(m[1], "\n", ""))
	if err != nil {
		return nil
	}
	p, err := parseOuter(raw)
	if err != nil {
		return nil
	}
	return p
}

func parseOuter(raw []byte) (*Sshsig, error) {
	o := &reader{b: raw}
	magic, err := o.take(6)
	if err != nil || string(magic) != "SSHSIG" {
		return nil, errShort
	}
	ver, err := o.take(4)
	if err != nil || binary.BigEndian.Uint32(ver) != 1 {
		return nil, errShort
	}
	var f [5][]byte
	for i := range f {
		if f[i], err = o.str(); err != nil {
			return nil, err
		}
	}
	if !o.done() {
		return nil, errShort
	}
	sig := &reader{b: f[4]}
	typ, err := sig.str()
	if err != nil || string(typ) != SK {
		return nil, errShort
	}
	ec, err := sig.str()
	if err != nil {
		return nil, err
	}
	flags, err := sig.take(1)
	if err != nil {
		return nil, err
	}
	counter, err := sig.take(4)
	if err != nil || !sig.done() {
		return nil, errShort
	}
	cp := func(b []byte) []byte { return append([]byte{}, b...) }
	return &Sshsig{Blob: cp(f[0]), Namespace: string(f[1]), Reserved: cp(f[2]), Alg: string(f[3]), ECDSA: cp(ec), Flags: flags[0], Counter: cp(counter)}, nil
}

// SkFlags is a signature's flags, when it parses and (if namespace isn't "") is under namespace. ssh-keygen -Y
// verify accepts a signature whatever its flags, so taskbox reads them here.
func SkFlags(armoured, namespace string) (byte, bool) {
	p := ParseSshsig(armoured)
	if p == nil || (namespace != "" && p.Namespace != namespace) {
		return 0, false
	}
	return p.Flags, true
}

// SignatureKey is the base64 of the key a signature names, unchecked; "" when it doesn't parse.
func SignatureKey(armoured string) string {
	p := ParseSshsig(armoured)
	if p == nil {
		return ""
	}
	return base64.StdEncoding.EncodeToString(p.Blob)
}

// sshStrings splits a key blob into its fields: at most 8, each whole.
func sshStrings(blob []byte) [][]byte {
	var out [][]byte
	at := 0
	for at < len(blob) {
		if at+4 > len(blob) || len(out) >= 8 {
			return nil
		}
		n := binary.BigEndian.Uint32(blob[at:])
		at += 4
		if uint64(n) > uint64(len(blob)-at) {
			return nil
		}
		out = append(out, blob[at:at+int(n)])
		at += int(n)
	}
	return out
}

var (
	keyLineRe = regexp.MustCompile(`^([a-z0-9@.-]+) ([A-Za-z0-9+/]+={0,2})$`)
	appRe     = regexp.MustCompile(`^ssh:[\x21-\x7e]{0,60}$`)
)

// SkKeyProblem says why v isn't one sk-ecdsa-sha2-nistp256@openssh.com key line (type and base64, no comment);
// "" when it is. v is any JSON value as it was read.
func SkKeyProblem(v any) string {
	shape := copy.Say("key.shape")
	s, ok := v.(string)
	if !ok || len(s) > 1000 {
		return shape
	}
	m := keyLineRe.FindStringSubmatch(s)
	if m == nil || m[1] != SK {
		return shape
	}
	typ := m[1]
	blob, err := base64.StdEncoding.DecodeString(m[2])
	if err != nil || base64.StdEncoding.EncodeToString(blob) != m[2] {
		return shape
	}
	f := sshStrings(blob)
	if f == nil || len(f) == 0 || string(f[0]) != typ {
		return copy.Say("key.not-type", "shape", shape, "type", typ)
	}
	ok = len(f) == 4 && string(f[1]) == "nistp256" && len(f[2]) == 65 && f[2][0] == 4 && appRe.Match(f[3])
	if !ok {
		return copy.Say("key.not-type", "shape", shape, "type", typ)
	}
	return ""
}

func sshString(b []byte) []byte {
	out := make([]byte, 4, 4+len(b))
	binary.BigEndian.PutUint32(out, uint32(len(b)))
	return append(out, b...)
}

// SignsInProcess says whether armoured is key's signature over message under namespace, checked here: P-256 over
// PROTOCOL.sshsig's signed data, as PROTOCOL.u2f wraps it. presence: the user-present flag is needed.
func SignsInProcess(key string, message []byte, armoured, namespace string, presence bool) bool {
	p := ParseSshsig(armoured)
	parts := strings.Split(key, " ")
	if p == nil || len(parts) < 2 || base64.StdEncoding.EncodeToString(p.Blob) != parts[1] || p.Namespace != namespace || (presence && p.Flags&0x01 == 0) {
		return false
	}
	var h func() hash.Hash
	switch p.Alg {
	case "sha512":
		h = sha512.New
	case "sha256":
		h = sha256.New
	default:
		return false
	}
	k := &reader{b: p.Blob}
	typ, e1 := k.str()
	curve, e2 := k.str()
	q, e3 := k.str()
	app, e4 := k.str()
	if errors.Join(e1, e2, e3, e4) != nil || string(typ) != SK || string(curve) != "nistp256" || len(q) != 65 || q[0] != 4 {
		return false
	}
	sum := func(f func() hash.Hash, b ...[]byte) []byte {
		x := f()
		for _, p := range b {
			x.Write(p)
		}
		return x.Sum(nil)
	}
	digest := sum(h, message)
	signed := bytes.Join([][]byte{[]byte("SSHSIG"), sshString([]byte(p.Namespace)), sshString(p.Reserved), sshString([]byte(p.Alg)), sshString(digest)}, nil)
	sk := bytes.Join([][]byte{sum(sha256.New, app), {p.Flags}, p.Counter, sum(sha256.New, signed)}, nil)
	pub, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), q)
	if err != nil {
		return false
	}
	r, s, ok := RS(p.ECDSA)
	if !ok {
		return false
	}
	return ecdsa.Verify(pub, sum(sha256.New, sk), new(big.Int).SetBytes(r), new(big.Int).SetBytes(s))
}
