package peer

import (
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
)

// PeerNS is the namespace the device key signs messages between Macs under (keys.ts PEER_NS).
const PeerNS = "taskbox-peer"

// DeviceKey is this Mac's device key (keys.ts DeviceKey): its key line, and an armoured SSH signature over a
// message, under PeerNS unless another namespace is named (TLSNS). Making the Secure Enclave key and signing with
// it through Apple's ssh-keygen come with the background process.
type DeviceKey interface {
	Key() string
	Sign(message, namespace string) (string, error)
}

// Verify says whether armoured is key's signature over message under PeerNS, checked in process.
func Verify(key, message, armoured string) bool {
	return SignsInProcess(key, []byte(message), armoured, PeerNS, false)
}

// ScreenLocked reads ioreg's console sessions line, "IOConsoleUsers" = ({...},{...}): a {} per session, naming
// its user and, while its screen is locked, "CGSSessionScreenIsLocked"=Yes. Braces inside quoted names don't count.
func ScreenLocked(line string, uid int) bool {
	var sessions []string
	depth, from, quoted := 0, 0, false
	for i := 0; i < len(line); i++ {
		c := line[i]
		switch {
		case quoted:
			if c == '\\' {
				i++
			} else if c == '"' {
				quoted = false
			}
		case c == '"':
			quoted = true
		case c == '{':
			if depth == 0 {
				from = i
			}
			depth++
		case c == '}':
			depth--
			if depth == 0 {
				sessions = append(sessions, line[from:i+1])
			}
		}
	}
	user := regexp.MustCompile(fmt.Sprintf(`"kCGSSessionUserIDKey"=%d\b`, uid))
	locked := regexp.MustCompile(`"CGSSessionScreenIsLocked"=Yes\b`)
	for _, d := range sessions {
		if user.MatchString(d) {
			return locked.MatchString(d)
		}
	}
	return false
}

var hash40 = regexp.MustCompile(`^[0-9A-Fa-f]{40}$`)

// LabelHashes is the 40-hex hashes sc_auth list-ctk-identities shows for keys with this label.
func LabelHashes(out, label string) []string {
	seen := map[string]bool{}
	hashes := []string{}
	lines := strings.Split(out, "\n")
	if len(lines) > 1000 {
		lines = lines[:1000]
	}
	for _, l := range lines {
		w := strings.Fields(l)
		has := false
		var h []string
		for _, x := range w {
			if x == label {
				has = true
			}
			if hash40.MatchString(x) {
				h = append(h, x)
			}
		}
		if has && len(h) == 1 {
			u := strings.ToUpper(h[0])
			if !seen[u] {
				seen[u] = true
				hashes = append(hashes, u)
			}
		}
	}
	return hashes
}

// PointHash is the hash sc_auth names a key by: SHA-1 of its EC point. "" for a key line that isn't one.
func PointHash(key string) string {
	parts := strings.Split(key, " ")
	if len(parts) < 2 {
		return ""
	}
	blob, err := base64.StdEncoding.DecodeString(parts[1])
	if err != nil {
		return ""
	}
	r := &reader{b: blob}
	if _, err := r.str(); err != nil {
		return ""
	}
	if _, err := r.str(); err != nil {
		return ""
	}
	q, err := r.str()
	if err != nil {
		return ""
	}
	h := sha1.Sum(q)
	return strings.ToUpper(hex.EncodeToString(h[:]))
}
