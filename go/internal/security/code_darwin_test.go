//go:build darwin

package security

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
)

// These call Apple's Security framework for real, so they run only where TASKBOX_REAL_SECURITY=1 says so: CI's
// GitHub-hosted runners. Nothing here touches a keychain or can raise a dialog, but an owner's Mac is never the
// test bed.
func needsRealSecurity(t *testing.T) {
	t.Helper()
	if os.Getenv("TASKBOX_REAL_SECURITY") != "1" {
		t.Skip("calls the Security framework: CI only (TASKBOX_REAL_SECURITY=1)")
	}
}

const reqFailed = "(OSStatus -67050)" // errSecCSReqFailed: valid code that doesn't meet the requirement

// The test binary's own cdhash, from codesign: the go linker (or ld, with cgo) signs an arm64 binary ad hoc.
func ownCdhash(t *testing.T) string {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	out, _ := exec.Command("/usr/bin/codesign", "--display", "--verbose=3", self).CombinedOutput()
	m := regexp.MustCompile(`(?m)^CDHash=([0-9a-f]{40})$`).FindStringSubmatch(string(out))
	if m == nil {
		if runtime.GOARCH != "arm64" {
			t.Skip("this build isn't signed (only arm64 builds are signed by the linker)")
		}
		t.Fatalf("codesign shows no CDHash for %s:\n%s", self, out)
	}
	return m[1]
}

func TestTheCheckTakesItsOwnSignature(t *testing.T) {
	needsRealSecurity(t)
	path, err := CheckSelf(`cdhash H"` + ownCdhash(t) + `"`)
	if err != nil {
		t.Fatal(err)
	}
	self, _ := os.Executable()
	if resolved(path) != resolved(self) {
		t.Fatalf("path %s, not %s", path, self)
	}
}

func TestTheTeamRequirementRefusesAnAdHocBuild(t *testing.T) {
	needsRealSecurity(t)
	ownCdhash(t)
	if _, err := CheckSelf(TeamRequirement); err == nil || err.Error() != notSigned(-67050).Error() {
		t.Fatalf("got %v, want %q", err, notSigned(-67050))
	}
}

func TestARequirementThatDoesntParseIsNoCode(t *testing.T) {
	needsRealSecurity(t)
	if _, err := CheckSelf("this is not a requirement"); err == nil || !strings.HasPrefix(err.Error(), "macOS couldn't read") {
		t.Fatalf("got %v", err)
	}
}

func TestATokenThatNamesNoProcessIsNoCode(t *testing.T) {
	needsRealSecurity(t)
	for _, token := range [][]byte{nil, {1, 2, 3}} {
		if _, err := CodeOf(token, "anchor apple"); err == nil || !strings.HasPrefix(err.Error(), "macOS couldn't read") {
			t.Fatalf("token %v: got %v", token, err)
		}
	}
}

// Another process, signed by Apple: /usr/bin/nc connects, and the agent's side reads its token. Once nc has
// exited, the same token names nothing.
func TestAnotherProcessByItsToken(t *testing.T) {
	needsRealSecurity(t)
	dir, err := os.MkdirTemp("", "tb.")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "s")
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: sock, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	nc := exec.Command("/usr/bin/nc", "-U", sock)
	stdin, err := nc.StdinPipe() // held open, so nc stays until killed
	if err != nil {
		t.Fatal(err)
	}
	defer stdin.Close()
	if err := nc.Start(); err != nil {
		t.Fatal(err)
	}
	conn, err := l.AcceptUnix()
	if err != nil {
		nc.Process.Kill()
		t.Fatal(err)
	}
	defer conn.Close()
	token := PeerToken(conn) // conn stays open: nc exits when it closes
	if token == nil {
		nc.Process.Kill()
		t.Fatal("no token")
	}
	path, err := CodeOf(token, "anchor apple")
	team, teamErr := CodeOf(token, TeamRequirement)
	conn.Close()
	nc.Process.Kill()
	nc.Wait()
	if err != nil || path != "/usr/bin/nc" {
		t.Errorf("anchor apple: %q, %v", path, err)
	}
	if teamErr == nil || !strings.HasSuffix(teamErr.Error(), reqFailed) {
		t.Errorf("team requirement: %q, %v", team, teamErr)
	}
	if path, err := CodeOf(token, "anchor apple"); err == nil || !strings.HasPrefix(err.Error(), "macOS couldn't read") {
		t.Errorf("after nc exited: %q, %v", path, err)
	}
}
