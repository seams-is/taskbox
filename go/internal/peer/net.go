package peer

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
)

// The bytes between machines (net.ts): HTTP on one port, every body a signed envelope (wire.go), and only over a
// network that encrypts every hop, so job logs, outputs and payloads are never readable on a LAN. Over Tailscale it
// is plain HTTP inside its WireGuard; on the direct path it is HTTPS, each side's certificate pinned at pairing
// (tls.go). taskbox listens only on this machine's addresses on a network (never 0.0.0.0), answers only addresses
// that network allows, and sends only to them.

const (
	mb = 1 << 20
	gb = 1 << 30
	// SourceMax is a job's code, as one archive (limits.ts SOURCE_MAX).
	SourceMax = 2 * gb
	// OutputsMax is a job's outputs, as one archive (limits.ts OUTPUTS_MAX).
	OutputsMax = 2 * gb
)

// SizeText is a size as the words say it: "300 MB", "2 GB", "1.5 GB" (limits.ts sizeText).
func SizeText(bytes int64) string {
	if bytes < gb {
		return copy.Say("unit.mb", "n", max(1, js.Round(float64(bytes)/mb)))
	}
	return copy.Say("unit.gb", "n", js.Round(float64(bytes)/gb*10)/10)
}

// EnvelopeHeader carries a signed message that travels beside bytes, as base64url JSON.
const EnvelopeHeader = "x-taskbox-envelope"

func toHeader(e Envelope) string { return base64.RawURLEncoding.EncodeToString(js.Marshal(e)) }

// fromHeader is the JSON in a header, or nil when there is none or it isn't base64url JSON.
func fromHeader(v string) json.RawMessage {
	if v == "" || len(v) > 2*BodyMax {
		return nil
	}
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(v, "="))
	if err != nil || !json.Valid(b) {
		return nil
	}
	return b
}

// textOf reads a body, refused (ok false) past max: a peer can't make this Mac hold more than a message's worth.
func textOf(body io.Reader, length int64, max int) ([]byte, bool) {
	if length > int64(max) {
		return nil, false
	}
	b, err := io.ReadAll(io.LimitReader(body, int64(max)+1))
	if err != nil || len(b) > max {
		return nil, false
	}
	return b, true
}

// Allow says which addresses may talk to taskbox, and be talked to: a network's. Tests on loopback pass their own.
type Allow func(ip string) bool

var addressRe = regexp.MustCompile(`^([^:\s]+)(?::(\d{1,5}))?$`)

// lookup is how a name becomes an IPv4 address: MagicDNS gives the tailnet one, the system's resolver a LAN one.
var lookup = func(ctx context.Context, name string) (string, error) {
	ips, err := net.DefaultResolver.LookupIP(ctx, "ip4", name)
	if err != nil {
		return "", err
	}
	if len(ips) == 0 {
		return "", &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
	}
	return ips[0].String(), nil
}

// PlaceOf is "host" or "host:port" as an IPv4 address and port, allowed by a network. A name is looked up first
// and the address it gave is the one used.
func PlaceOf(ctx context.Context, address string, allow Allow) (string, int, error) {
	m := addressRe.FindStringSubmatch(address)
	if m == nil {
		return "", 0, errors.New(copy.Say("net.not-address", "address", address))
	}
	ip := m[1]
	if net.ParseIP(ip) == nil {
		var err error
		if ip, err = lookup(ctx, m[1]); err != nil {
			return "", 0, err
		}
	}
	if !allow(ip) {
		return "", 0, errors.New(copy.Say("net.off-tailnet", "mac", m[1], "ip", ip))
	}
	port := PeerPort
	if m[2] != "" {
		port, _ = strconv.Atoi(m[2])
	}
	return ip, port, nil
}

// URLOf is an address's plain http base URL (Tailscale's path).
func URLOf(ctx context.Context, address string, allow Allow) (string, error) {
	ip, port, err := PlaceOf(ctx, address, allow)
	if err != nil {
		return "", err
	}
	return "http://" + net.JoinHostPort(ip, strconv.Itoa(port)), nil
}

// Unreached is a request that went nowhere, as peer.ts unreachedWhy reads it: Code "NOT_CARRIED" (plain HTTP
// refused off Tailscale) or "NO_PIN" (the direct path with no pinned certificate), and Direct when it failed on the
// direct path, where a refusal is often Local Network or a firewall, not taskbox being quit.
type Unreached struct {
	Err    error
	Code   string
	Direct bool
}

func (u *Unreached) Error() string { return u.Err.Error() }
func (u *Unreached) Unwrap() error { return u.Err }

// Transport is how this Mac reaches others (agent.ts Transport, net.ts httpTransport). allow: every network's
// addresses; tls: those on the direct path; plain: where plain HTTP may go outside the direct path, only an address
// Tailscale is up for and lists here, so it travels inside WireGuard and never over the default route.
//
// A machine with a pinned certificate is always reached over HTTPS pinned to it, wherever its address now points:
// never plain HTTP. One without is reached over HTTPS only on the direct path, and there only for hello: first
// contact reads the certificate the address presents (Peek), hands it to saw with the address it resolved to, then
// reads hello pinned to it. Pairing then checks that the device key signed it (BoundKey) before anything that
// matters is sent.
type Transport struct {
	allow, tls, plain Allow
	pinned            Pinned
	client            *http.Client
}

// NewTransport makes one. tls and plain nil: never the direct path; plain HTTP anywhere allowed.
func NewTransport(allow, tlsOn, plain Allow) *Transport {
	if tlsOn == nil {
		tlsOn = func(string) bool { return false }
	}
	if plain == nil {
		plain = func(string) bool { return true }
	}
	return &Transport{allow: allow, tls: tlsOn, plain: plain, client: &http.Client{
		Transport:     &http.Transport{Proxy: nil, MaxIdleConnsPerHost: 4, IdleConnTimeout: 90 * time.Second},
		CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("redirect") },
	}}
}

// Saw is told, on first contact, the certificate the address presented ("" on plain HTTP) and where it resolved.
type Saw func(cert, at string)

func (t *Transport) at(ctx context.Context, address, path, cert string, req func(url string) (*http.Request, error), saw Saw) (*http.Response, error) {
	ip, port, err := PlaceOf(ctx, address, t.allow)
	if err != nil {
		return nil, err
	}
	where := ip
	if port != PeerPort {
		where = net.JoinHostPort(ip, strconv.Itoa(port))
	}
	host := net.JoinHostPort(ip, strconv.Itoa(port))
	pin := cert
	if pin == "" && !t.tls(ip) {
		if !t.plain(ip) {
			return nil, &Unreached{Err: errors.New(copy.Say("net.tailscale-off", "address", address)), Code: "NOT_CARRIED"}
		}
		if saw != nil {
			saw("", where)
		}
		r, err := req("http://" + host + path)
		if err != nil {
			return nil, err
		}
		return t.client.Do(r.WithContext(ctx))
	}
	direct := func(err error) error {
		var u *Unreached
		if errors.As(err, &u) {
			u.Direct = true
			return u
		}
		return &Unreached{Err: err, Direct: true}
	}
	if pin == "" && saw != nil {
		if pin, err = Peek(ctx, ip, port); err != nil {
			return nil, direct(err)
		}
		saw(pin, where)
	}
	if pin == "" {
		return nil, direct(&Unreached{Err: errors.New(copy.Say("net.no-pin", "address", address)), Code: "NO_PIN"})
	}
	r, err := req("https://" + host + path)
	if err != nil {
		return nil, err
	}
	res, err := t.pinned.Client(pin).Do(r.WithContext(ctx))
	if err != nil {
		return nil, direct(err)
	}
	return res, nil
}

// capped is a reply's JSON: refused unless 2xx and within BodyMax.
func capped(r *http.Response) (json.RawMessage, error) {
	defer r.Body.Close()
	if r.StatusCode < 200 || r.StatusCode > 299 {
		return nil, errors.New(copy.Say("net.http", "status", r.StatusCode))
	}
	b, ok := textOf(r.Body, r.ContentLength, BodyMax)
	if !ok {
		return nil, errors.New(copy.Say("net.too-big"))
	}
	if !json.Valid(b) {
		return nil, errors.New(copy.Say("socket.not-json"))
	}
	return b, nil
}

func jsonPost(body []byte) func(string) (*http.Request, error) {
	return func(url string) (*http.Request, error) {
		r, err := http.NewRequest(http.MethodPost, url, strings.NewReader(string(body)))
		if err == nil {
			r.Header.Set("content-type", "application/json")
		}
		return r, err
	}
}

// TLS says whether an address is on the direct path, so pairing there binds and pins its certificate.
func (t *Transport) TLS(address string) bool { return t.tls(address) }

// Probe is a bare TCP connect to the address's port: "open", "refused" (the Mac answered, or the connect failed
// some other way), or "timeout" (nothing came back, as when a firewall drops it).
func (t *Transport) Probe(address string, timeout time.Duration) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	ip, port, err := PlaceOf(ctx, address, t.allow)
	if err != nil {
		return "", err
	}
	var d net.Dialer
	c, err := d.DialContext(ctx, "tcp", net.JoinHostPort(ip, strconv.Itoa(port)))
	if err == nil {
		c.Close()
		return "open", nil
	}
	var ne net.Error
	if ctx.Err() != nil || (errors.As(err, &ne) && ne.Timeout()) {
		return "timeout", nil
	}
	return "refused", nil
}

// Post sends a signed envelope and returns the signed reply. cert: the certificate pinned for the machine there.
func (t *Transport) Post(address string, e Envelope, timeout time.Duration, cert string) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	r, err := t.at(ctx, address, "/v1", cert, jsonPost(js.Marshal(e)), nil)
	if err != nil {
		return nil, err
	}
	return capped(r)
}

// Hello is what any machine may read. saw: the address it resolved to, and on the direct path the certificate
// it presented, unchecked.
func (t *Transport) Hello(address string, timeout time.Duration, saw Saw) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	if saw == nil {
		saw = func(string, string) {}
	}
	r, err := t.at(ctx, address, "/v1/hello", "", func(url string) (*http.Request, error) { return http.NewRequest(http.MethodGet, url, nil) }, saw)
	if err != nil {
		return nil, err
	}
	return capped(r)
}

// Upload sends a file's bytes beside a signed message naming them, and returns the signed reply.
func (t *Transport) Upload(address string, e Envelope, file string, timeout time.Duration, cert string) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	f, err := os.Open(file)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	r, err := t.at(ctx, address, "/v1/upload", cert, func(url string) (*http.Request, error) {
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			return nil, err
		}
		r, err := http.NewRequest(http.MethodPost, url, io.NopCloser(f))
		if err == nil {
			r.ContentLength = st.Size()
			r.Header.Set(EnvelopeHeader, toHeader(e))
		}
		return r, err
	}, nil)
	if err != nil {
		return nil, err
	}
	return capped(r)
}

// Download sends a signed message asking for bytes: they go to file, and the signed reply naming them comes back.
// A refusal comes as a plain reply, with no bytes.
func (t *Transport) Download(address string, e Envelope, file string, timeout time.Duration, cert string) (json.RawMessage, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	r, err := t.at(ctx, address, "/v1/outputs", cert, jsonPost(js.Marshal(e)), nil)
	if err != nil {
		return nil, err
	}
	if r.StatusCode < 200 || r.StatusCode > 299 {
		r.Body.Close()
		return nil, errors.New(copy.Say("net.http", "status", r.StatusCode))
	}
	reply := fromHeader(r.Header.Get(EnvelopeHeader))
	if reply == nil {
		return capped(r)
	}
	defer r.Body.Close()
	tooBig := errors.New(copy.Say("bounds.outputs-too-big", "max", SizeText(OutputsMax)))
	if r.ContentLength > OutputsMax {
		return nil, tooBig
	}
	f, err := os.OpenFile(file, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, err
	}
	n, err := io.Copy(f, io.LimitReader(r.Body, OutputsMax+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return nil, err
	}
	if n > OutputsMax {
		return nil, tooBig
	}
	return reply, nil
}

// Close closes the pinned clients' connections.
func (t *Transport) Close() {
	t.pinned.Close()
	t.client.CloseIdleConnections()
}

// Receiver is the background process's side of what other Macs send (agent.ts hello, receive, receiveUpload,
// receiveDownload). Each answer is written as JSON.
type Receiver interface {
	Hello(direct bool) any
	Receive(body json.RawMessage, from string) any
	ReceiveUpload(e json.RawMessage, body io.Reader) any
	// ReceiveDownload's file, when not "", streams after the reply, which rides in the envelope header.
	ReceiveDownload(body json.RawMessage) (reply any, file string)
}

// Server answers other Macs on one address.
type Server struct {
	srv  *http.Server
	ln   net.Listener
	Port int
}

// Stop closes the listener and every connection on it at once. The listener is closed here too: Serve may not
// have taken it yet.
func (s *Server) Stop() {
	s.ln.Close()
	s.srv.Close()
}

func text(w http.ResponseWriter, status int, body string) {
	w.Header().Set("content-type", "text/plain;charset=utf-8")
	w.WriteHeader(status)
	io.WriteString(w, body)
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("content-type", "application/json;charset=utf-8")
	w.Write(js.Marshal(v))
}

// Serve answers other Macs on hostname: over TLS with this machine's certificate on the direct path (id), else
// plain HTTP inside Tailscale. Reads need pairing, like changes: only /v1/hello answers anyone on the network, with
// no work in it. A request from an address the network doesn't allow (a VM's bridge, another network) is refused.
func Serve(recv Receiver, hostname string, port int, allow Allow, id *Identity) (*Server, error) {
	ln, err := net.Listen("tcp", net.JoinHostPort(hostname, strconv.Itoa(port)))
	if err != nil {
		return nil, err
	}
	direct := id != nil
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		from, _, _ := net.SplitHostPort(r.RemoteAddr)
		from = strings.TrimPrefix(from, "::ffff:")
		if !allow(from) {
			text(w, http.StatusForbidden, copy.Say("net.tailnet-only"))
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/hello":
			writeJSON(w, recv.Hello(direct))
			return
		case r.Method == http.MethodPost && r.URL.Path == "/v1/upload":
			e := fromHeader(r.Header.Get(EnvelopeHeader))
			if e == nil {
				text(w, http.StatusBadRequest, copy.Say("net.unsigned"))
				return
			}
			// A job's code can be large; it is read only after its signed message checks (the receiver's job).
			writeJSON(w, recv.ReceiveUpload(e, http.MaxBytesReader(w, r.Body, SourceMax+BodyMax)))
			return
		case r.Method != http.MethodPost || (r.URL.Path != "/v1" && r.URL.Path != "/v1/outputs"):
			text(w, http.StatusNotFound, copy.Say("net.not-found"))
			return
		}
		body, ok := textOf(r.Body, r.ContentLength, BodyMax)
		if !ok {
			text(w, http.StatusRequestEntityTooLarge, copy.Say("fetch.too-big"))
			return
		}
		if !json.Valid(body) {
			text(w, http.StatusBadRequest, copy.Say("socket.not-json"))
			return
		}
		if r.URL.Path == "/v1/outputs" {
			reply, file := recv.ReceiveDownload(body)
			if file == "" {
				writeJSON(w, reply)
				return
			}
			f, err := os.Open(file)
			if err != nil {
				writeJSON(w, js.Obj{{K: "ok", V: false}, {K: "why", V: err.Error()}})
				return
			}
			defer f.Close()
			var e Envelope
			raw := js.Marshal(reply)
			if json.Unmarshal(raw, &e) != nil {
				writeJSON(w, reply)
				return
			}
			w.Header().Set(EnvelopeHeader, toHeader(e))
			w.Header().Set("content-type", "application/x-tar")
			if st, err := f.Stat(); err == nil {
				w.Header().Set("content-length", strconv.FormatInt(st.Size(), 10))
			}
			io.Copy(w, f)
			return
		}
		writeJSON(w, recv.Receive(body, from))
	})
	srv := &http.Server{Handler: h, ReadHeaderTimeout: 20 * time.Second, IdleTimeout: 2 * time.Minute, ErrorLog: log.New(io.Discard, "", 0)} // a peer's failed handshake isn't news
	served := ln
	if id != nil {
		served = tls.NewListener(ln, ServerConfig(id))
	}
	go srv.Serve(served)
	return &Server{srv: srv, ln: ln, Port: ln.Addr().(*net.TCPAddr).Port}, nil
}

// DownReads: one read of the network that fails or times out isn't down. The listeners, and the log follows and
// transfers other Macs have open on them, stay until this many reads in a row lack every address.
const DownReads = 3

// Listener follows this machine's addresses on one network: a server on each, none while it has none, and the
// set kept as addresses come and go (net.ts peerListener). Sync is called after each read of the network.
type Listener struct {
	recv      Receiver
	addresses func() []string
	port      int
	allow     Allow
	log       func(string)
	id        *Identity

	mu     sync.Mutex
	cur    map[string]*Server
	order  []string
	missed int
	down   bool
	said   string
}

// NewListener makes one. port 0 is PeerPort; id: the direct path's, which answers over TLS.
func NewListener(recv Receiver, addresses func() []string, port int, allow Allow, log func(string), id *Identity) *Listener {
	if port == 0 {
		port = PeerPort
	}
	return &Listener{recv: recv, addresses: addresses, port: port, allow: allow, log: log, id: id, cur: map[string]*Server{}}
}

func (l *Listener) tell(line string) {
	if line != l.said {
		l.said = line
		l.log(line)
	}
}

func (l *Listener) drop(at string) {
	if s := l.cur[at]; s != nil {
		s.Stop()
	}
	delete(l.cur, at)
	for i, a := range l.order {
		if a == at {
			l.order = append(l.order[:i], l.order[i+1:]...)
			break
		}
	}
}

// Sync brings the servers in line with the addresses read now.
func (l *Listener) Sync() {
	want := l.addresses()
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.cur) > 0 && len(want) == 0 {
		l.missed++
		if l.missed < DownReads {
			return
		}
	}
	l.missed = 0
	was := len(l.cur) > 0
	wanted := map[string]bool{}
	for _, a := range want {
		wanted[a] = true
	}
	for _, at := range append([]string{}, l.order...) {
		if !wanted[at] {
			l.drop(at)
		}
	}
	if len(want) == 0 {
		switch {
		case was && l.id != nil:
			l.tell(copy.Say("net.direct-stopped"))
		case was:
			l.tell(copy.Say("net.stopped-answering", "n", strconv.Itoa(DownReads)))
		case !l.down && l.id != nil:
			l.tell(copy.Say("net.direct-not-answering"))
		case !l.down:
			l.tell(copy.Say("net.not-answering"))
		}
		l.down = true
		return
	}
	l.down = false
	for _, at := range want {
		if l.cur[at] != nil {
			continue
		}
		s, err := Serve(l.recv, at, l.port, l.allow, l.id)
		if err != nil {
			l.tell(copy.Say("net.cant-answer", "at", at, "why", err.Error()))
			continue
		}
		l.cur[at] = s
		l.order = append(l.order, at)
		l.tell(copy.Say("net.answering", "at", at, "port", strconv.Itoa(s.Port)))
	}
}

// Port is the first server's port, or 0 with none.
func (l *Listener) Port() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.order) == 0 {
		return 0
	}
	return l.cur[l.order[0]].Port
}

// Stop closes every server.
func (l *Listener) Stop() {
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, at := range append([]string{}, l.order...) {
		l.drop(at)
	}
}
