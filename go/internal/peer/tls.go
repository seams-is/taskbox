package peer

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io/fs"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
)

// TLS on the direct path (tls.ts): this machine's TLS key, a self-signed certificate for it, and the statement
// that binds the certificate to the device key. TLS 1.3 with a P-256 key and SSHSIG, so any OS can do the same.
//
// The TLS key is software, in a 0600 file beside the device key: the TLS stack can't use a hardware key. What makes
// it this machine's is the device key's signature over a statement naming the certificate, sent in /v1/hello and in
// a pairing ask. A peer pins the certificate only once that statement checks and the pairing code (which covers the
// device key) matches on both screens, so a machine in the middle with its own certificate shows another code.
// After pairing, the certificate is the only trust anchor for that peer: the client takes exactly that
// certificate's bytes and nothing else, so no name or IP is checked or needed in it.

const (
	TLSNS   = "taskbox-tls" // the namespace the device key signs a TLS statement under: never a message between machines
	TLSFile = "tls.pem"     // in the device key's folder
	CertMax = 4096          // a certificate's DER bytes: this one is about 400
)

// Group is the key exchange, on both sides: TLS 1.3 with only the hybrid post-quantum group X25519MLKEM768, so a
// recorded session can't be opened later by a quantum computer. There is no classical fallback: a peer offering
// only X25519 is refused, as the TypeScript build refuses it.
//
// crypto/tls (Go 1.24 and later; this module pins Go 1.27.5) has X25519MLKEM768 as CurveID 4588 (0x11ec, IANA's
// codepoint). With Config.CurvePreferences set, only the groups listed are offered or taken: the tlsmlkem and
// tlssecpmlkem GODEBUG settings change only the default list (crypto/tls defaults.go defaultCurveEnabled, reached
// only when CurvePreferences is empty), and tlskex can only restrict further. So a GODEBUG in the environment can
// take the group away, which fails the handshake, but can never put a classical one in its place. VerifyConnection
// then checks the connection's own CurveID and version, so a handshake that somehow got another is closed before
// a byte is sent.
const Group = tls.X25519MLKEM768

var errNotPQ = errors.New("not TLS 1.3 with X25519MLKEM768")

func pq(cs tls.ConnectionState) error {
	if cs.Version != tls.VersionTLS13 || cs.CurveID != Group {
		return errNotPQ
	}
	return nil
}

// Identity is a TLS key and its certificate: the key as PKCS#8 PEM, the certificate as PEM, and its DER in
// base64, which a statement names and a peer pins.
type Identity struct {
	Key  string
	Cert string
	DER  string
	pair tls.Certificate
}

// MakeIdentity makes a P-256 key, or certifies key when one is given, with a certificate valid from a day back (a
// peer's clock may be behind) for 100 years. It is its own trust anchor: CA true, critical.
func MakeIdentity(now int64, key *ecdsa.PrivateKey) (*Identity, error) {
	if key == nil {
		var err error
		if key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader); err != nil {
			return nil, err
		}
	}
	serial := make([]byte, 16)
	rand.Read(serial)
	serial[0] = serial[0]&0x7f | 0x01 // positive and not zero-led
	from := time.UnixMilli(now - 24*3600_000).UTC()
	name := pkix.Name{CommonName: "taskbox"}
	tmpl := &x509.Certificate{
		SerialNumber:          new(big.Int).SetBytes(serial),
		Subject:               name,
		Issuer:                name,
		NotBefore:             from,
		NotAfter:              from.AddDate(100, 0, 0),
		BasicConstraintsValid: true,
		IsCA:                  true,
		SignatureAlgorithm:    x509.ECDSAWithSHA256,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		return nil, err
	}
	k8, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, err
	}
	return identityOf(string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: k8})), PEMOf(base64.StdEncoding.EncodeToString(der)))
}

// PEMOf is a certificate's DER, base64, in PEM armour, as tls.ts pemOf writes it.
func PEMOf(der string) string {
	var b bytes.Buffer
	b.WriteString("-----BEGIN CERTIFICATE-----\n")
	for len(der) > 64 {
		b.WriteString(der[:64] + "\n")
		der = der[64:]
	}
	b.WriteString(der + "\n-----END CERTIFICATE-----\n")
	return b.String()
}

// identityOf checks that the key and certificate are one P-256 pair.
func identityOf(keyPEM, certPEM string) (*Identity, error) {
	pair, err := tls.X509KeyPair([]byte(certPEM), []byte(keyPEM))
	if err != nil {
		return nil, err
	}
	if len(pair.Certificate) != 1 || len(pair.Certificate[0]) > CertMax {
		return nil, errors.New("not one certificate")
	}
	return &Identity{Key: keyPEM, Cert: certPEM, DER: base64.StdEncoding.EncodeToString(pair.Certificate[0]), pair: pair}, nil
}

// Unreadable is a TLS file that exists but can't be read or doesn't hold a key and its certificate: an error to
// report, never replaced, since peers pinned its certificate.
type Unreadable struct{ msg string }

func (e *Unreadable) Error() string { return e.msg }

var (
	keyBlock  = regexp.MustCompile(`-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----\n`)
	certBlock = regexp.MustCompile(`-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\n`)
)

// LoadIdentity is the identity in file, or a new one made there when there is no file. Only a missing file makes
// one: a file that can't be read, or doesn't hold a key and its certificate, is *Unreadable. A new one is written
// whole: a fresh temp file (never through a link), fsynced, renamed over, and the folder fsynced.
func LoadIdentity(file string, now int64) (*Identity, error) {
	text, err := os.ReadFile(file)
	if errors.Is(err, fs.ErrNotExist) {
		made, err := MakeIdentity(now, nil)
		if err != nil {
			return nil, err
		}
		return made, writeIdentity(file, made)
	}
	if err != nil {
		return nil, &Unreadable{copy.Say("tls.unreadable", "file", file, "why", reason(err))}
	}
	k, c := keyBlock.Find(text), certBlock.Find(text)
	if k != nil && c != nil {
		if id, err := identityOf(string(k), string(c)); err == nil {
			return id, nil
		}
	}
	return nil, &Unreadable{copy.Say("tls.damaged", "file", file)}
}

// reason is an error's words without Go's "open PATH:" prefix, as Node's message would say it.
func reason(err error) string {
	var pe *fs.PathError
	if errors.As(err, &pe) {
		return pe.Err.Error()
	}
	return err.Error()
}

func writeIdentity(file string, made *Identity) error {
	dir := filepath.Dir(file)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return err
	}
	tmp := file + "." + strconv.Itoa(os.Getpid()) + ".tmp"
	os.Remove(tmp)
	fd, err := syscall.Open(tmp, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o600)
	if err != nil {
		return &fs.PathError{Op: "open", Path: tmp, Err: err}
	}
	f := os.NewFile(uintptr(fd), tmp)
	_, err = f.WriteString(made.Key + made.Cert)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, file); err != nil {
		return err
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

// Statement is the device key's word that a certificate is this machine's: {v, kind: "tls", machine, cert, at},
// exactly as signed, and its armoured SSH signature under TLSNS.
type Statement struct {
	M string `json:"m"`
	S string `json:"s"`
}

// StatementOf signs a statement naming der as machine's certificate.
func StatementOf(key DeviceKey, machine, der string, at int64) (Statement, error) {
	m := string(js.Marshal(js.Obj{{K: "v", V: 1}, {K: "kind", V: "tls"}, {K: "machine", V: machine}, {K: "cert", V: der}, {K: "at", V: at}}))
	s, err := key.Sign(m, TLSNS)
	return Statement{M: m, S: s}, err
}

// statementText is a statement's m, when raw is an object whose m and s are strings within bounds.
func statementText(raw json.RawMessage) (Statement, bool) {
	var f map[string]json.RawMessage
	var st Statement
	if json.Unmarshal(raw, &f) != nil || f == nil || !isString(f["m"]) || !isString(f["s"]) {
		return st, false
	}
	if json.Unmarshal(f["m"], &st.M) != nil || json.Unmarshal(f["s"], &st.S) != nil {
		return st, false
	}
	return st, js.Len(st.M) <= 2*CertMax && js.Len(st.S) <= 4000
}

// BoundKey is the device key that signed st, if st names this machine and exactly this certificate; else "".
func BoundKey(raw json.RawMessage, machine, der string) string {
	st, ok := statementText(raw)
	if !ok {
		return ""
	}
	var v map[string]json.RawMessage
	if json.Unmarshal([]byte(st.M), &v) != nil || v == nil {
		return ""
	}
	var one float64
	var kind, mach, cert string
	if len(v["v"]) == 0 || json.Unmarshal(v["v"], &one) != nil || one != 1 {
		return ""
	}
	for _, f := range []struct {
		k    string
		into *string
	}{{"kind", &kind}, {"machine", &mach}, {"cert", &cert}} {
		if !isString(v[f.k]) || json.Unmarshal(v[f.k], f.into) != nil {
			return ""
		}
	}
	if kind != "tls" || mach != machine || cert != der {
		return ""
	}
	b64 := SignatureKey(st.S)
	if b64 == "" {
		return ""
	}
	key := SK + " " + b64
	if !SignsInProcess(key, []byte(st.M), st.S, TLSNS, false) {
		return ""
	}
	return key
}

var b64Re = regexp.MustCompile(`^[A-Za-z0-9+/]+={0,2}$`)

// StatedCert is the certificate a statement names, unchecked: what BoundKey is then asked about.
func StatedCert(raw json.RawMessage) string {
	var f map[string]json.RawMessage
	var m string
	if json.Unmarshal(raw, &f) != nil || f == nil || !isString(f["m"]) || json.Unmarshal(f["m"], &m) != nil || js.Len(m) > 2*CertMax {
		return ""
	}
	var v map[string]json.RawMessage
	var c string
	if json.Unmarshal([]byte(m), &v) != nil || v == nil || !isString(v["cert"]) || json.Unmarshal(v["cert"], &c) != nil || !b64Re.MatchString(c) {
		return ""
	}
	return c
}

// ServerConfig is the direct path's listener: this machine's certificate, TLS 1.3, X25519MLKEM768 only.
func ServerConfig(id *Identity) *tls.Config {
	return &tls.Config{
		Certificates:     []tls.Certificate{id.pair},
		MinVersion:       tls.VersionTLS13,
		MaxVersion:       tls.VersionTLS13,
		CurvePreferences: []tls.CurveID{Group},
		VerifyConnection: pq,
	}
}

var errNoCert = errors.New(copy.Say("tls.no-cert"))

// ClientConfig trusts exactly the certificate want (DER, base64) and nothing else: no chain, name or address is
// checked, since only that certificate passes. TLS 1.3 and X25519MLKEM768 only.
func ClientConfig(want string) *tls.Config {
	w, _ := base64.StdEncoding.DecodeString(want)
	return &tls.Config{
		InsecureSkipVerify: true, // replaced by VerifyConnection: the pinned certificate's bytes, or nothing
		MinVersion:         tls.VersionTLS13,
		MaxVersion:         tls.VersionTLS13,
		CurvePreferences:   []tls.CurveID{Group},
		VerifyConnection: func(cs tls.ConnectionState) error {
			if err := pq(cs); err != nil {
				return err
			}
			if len(w) == 0 || len(cs.PeerCertificates) == 0 || !bytes.Equal(cs.PeerCertificates[0].Raw, w) {
				return errors.New(copy.Say("tls.not-pinned"))
			}
			return nil
		},
	}
}

// Peek reads the certificate a TLS server at ip:port presents, without trusting it: first contact only (Add a
// Mac), whose statement then binds it to a device key before anything is sent that matters.
func Peek(ctx context.Context, ip string, port int) (string, error) {
	var got []byte
	cfg := &tls.Config{
		InsecureSkipVerify: true, // first contact: the statement checks it, not a chain
		MinVersion:         tls.VersionTLS13,
		MaxVersion:         tls.VersionTLS13,
		CurvePreferences:   []tls.CurveID{Group},
		VerifyConnection: func(cs tls.ConnectionState) error {
			if err := pq(cs); err != nil {
				return err
			}
			if len(cs.PeerCertificates) == 0 || len(cs.PeerCertificates[0].Raw) > CertMax {
				return errNoCert
			}
			got = cs.PeerCertificates[0].Raw
			return nil
		},
	}
	d := tls.Dialer{Config: cfg}
	c, err := d.DialContext(ctx, "tcp", net.JoinHostPort(ip, strconv.Itoa(port)))
	if err != nil {
		if ctx.Err() != nil {
			return "", errors.New(copy.Say("tls.timed-out"))
		}
		return "", err
	}
	c.Close()
	return base64.StdEncoding.EncodeToString(got), nil
}

// SessionsMax bounds the pinned clients kept: past it the oldest is closed.
const SessionsMax = 64

// Pinned keeps one HTTP client per pinned certificate, each trusting only that certificate and reusing its
// connections, as tls.ts Pinned keeps one fetch session each.
type Pinned struct {
	mu    sync.Mutex
	order []string
	byFP  map[string]*http.Client
}

func fingerprint(der string) string {
	b, _ := base64.StdEncoding.DecodeString(der)
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// Client is the client pinned to der.
func (p *Pinned) Client(der string) *http.Client {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.byFP == nil {
		p.byFP = map[string]*http.Client{}
	}
	k := fingerprint(der)
	if c, ok := p.byFP[k]; ok {
		return c
	}
	c := &http.Client{
		Transport: &http.Transport{TLSClientConfig: ClientConfig(der), ForceAttemptHTTP2: false, MaxIdleConnsPerHost: 4, IdleConnTimeout: 90 * time.Second},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("redirect") // redirect: "error", as fetch is told
		},
	}
	p.byFP[k] = c
	p.order = append(p.order, k)
	if len(p.order) > SessionsMax {
		old := p.order[0]
		p.order = p.order[1:]
		p.byFP[old].CloseIdleConnections()
		delete(p.byFP, old)
	}
	return c
}

// Close closes every pinned client's connections.
func (p *Pinned) Close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, c := range p.byFP {
		c.CloseIdleConnections()
	}
	p.byFP, p.order = nil, nil
}

// String is for logs: never the key.
func (id *Identity) String() string { return fmt.Sprintf("tls identity %s", fingerprint(id.DER)[:16]) }

// IdentityOf is a key and its certificate, PEM, as one identity: a test's, made by tls.ts.
func IdentityOf(keyPEM, certPEM string) (*Identity, error) { return identityOf(keyPEM, certPEM) }
