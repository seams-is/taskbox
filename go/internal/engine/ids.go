package engine

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"regexp"
	"strings"
)

// A machine is named by its device key and a person by their first person key: machine_ or person_ and the first
// 16 bytes of SHA-256 over the key's SSH wire blob (the base64 field), or over the key's text if it has none.
func hashKey(key string) string {
	var data []byte
	if f := strings.Fields(key); len(f) > 1 {
		data = b64(f[1])
	} else {
		data = []byte(key)
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:16])
}

// b64 decodes as Node's Buffer.from(s, "base64") does: either alphabet, padding optional, other characters skipped.
func b64(s string) []byte {
	var clean strings.Builder
	for _, c := range s {
		switch {
		case c == '=':
			goto done
		case c == '-':
			clean.WriteByte('+')
		case c == '_':
			clean.WriteByte('/')
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '+', c == '/':
			clean.WriteRune(c)
		}
	}
done:
	t := clean.String()
	if len(t)%4 == 1 {
		t = t[:len(t)-1]
	}
	out, _ := base64.RawStdEncoding.DecodeString(t)
	return out
}

func MachineID(key string) string { return "machine_" + hashKey(key) }
func PersonID(key string) string  { return "person_" + hashKey(key) }

var machineIDRe = regexp.MustCompile(`^machine_[0-9a-f]{32}$`)

func IsMachineID(v string) bool { return machineIDRe.MatchString(v) }
