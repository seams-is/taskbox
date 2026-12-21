package agent

import (
	"encoding/base64"
	"strings"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/peer"
)

// The person key's handover (handover.ts): the key from before rc.6 signs, once, that it hands over to the new one,
// and each paired Mac takes the new key only if the statement checks against the key it pinned.

// Handover is what Taskbox.app says of the old key: "made" (Old and Sig), "due" or "lost".
type Handover struct {
	State string
	Old   string
	Sig   string
}

// HandoverFiles go once every paired Mac has taken it, from the key folder.
var HandoverFiles = []string{"person.handover", "person.key", "person.pub"}

// HandoverText is what the old key signs.
func HandoverText(old, next string) string {
	// not copy: what the old key signs
	return "taskbox-person handover v1\n" + old + "\n" + next + "\n"
}

// HandoverProblem says why sig doesn't hand over from old to next (any JSON values as read); "" when it does.
func HandoverProblem(mac string, old, next, sig any) string {
	o, _ := old.(string)
	n, _ := next.(string)
	s, ok := sig.(string)
	if peer.SkKeyProblem(old) != "" || peer.SkKeyProblem(next) != "" || !ok {
		return copy.Say("handover.bad-sig", "mac", mac)
	}
	if peer.SignsInProcess(o, []byte(HandoverText(o, n)), s, PersonNS, true) {
		return ""
	}
	return copy.Say("handover.bad-sig", "mac", mac)
}

// HandoverOf reads the app's second line: "handover OLD-LINE SIG-BASE64", "handover-due" or "handover-lost"; nil
// for anything else.
func HandoverOf(line string) *Handover {
	w := strings.Fields(line)
	if len(w) == 0 {
		return nil
	}
	switch w[0] {
	case "handover-due":
		return &Handover{State: "due"}
	case "handover-lost":
		return &Handover{State: "lost"}
	case "handover":
	default:
		return nil
	}
	old := strings.Join(w[1:min(3, len(w))], " ")
	sig := ""
	if len(w) == 4 {
		b, _ := base64.StdEncoding.DecodeString(w[3])
		sig = string(b)
	}
	// not copy: ssh's armour
	if peer.SkKeyProblem(old) != "" || !strings.HasPrefix(sig, "-----BEGIN SSH SIGNATURE-----") {
		return &Handover{State: "lost"}
	}
	return &Handover{State: "made", Old: old, Sig: sig}
}
