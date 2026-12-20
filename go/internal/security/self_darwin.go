//go:build darwin

package security

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
)

// CheckSelf runs the caller check on this process, the way the agent runs it on a peer: it connects to itself
// over a local socket, reads the audit token from the accepted end and checks the code behind it against
// requirement. It returns that code's path, which must be this program's, or its app's. A signed build proves with it that the
// check works in the binary as shipped (go/stage0-proof.sh).
func CheckSelf(requirement string) (string, error) {
	dir, err := os.MkdirTemp("", "taskbox-check.") // short: a socket's path is at most 104 bytes
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "s")
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: sock, Net: "unix"})
	if err != nil {
		return "", err
	}
	defer l.Close()
	dialed := make(chan net.Conn, 1)
	go func() {
		c, err := net.Dial("unix", sock)
		if err != nil {
			l.Close() // Accept below returns
		}
		dialed <- c
	}()
	conn, err := l.AcceptUnix()
	if c := <-dialed; c != nil {
		defer c.Close()
	}
	if err != nil {
		return "", err
	}
	defer conn.Close()
	token := PeerToken(conn)
	if token == nil {
		return "", errNoToken
	}
	path, err := CodeOf(token, requirement)
	if err != nil {
		return "", err
	}
	self, err := os.Executable()
	if err != nil {
		return "", err
	}
	// For a bundle's main program the Security framework names the bundle (as CallerCheck takes the app).
	a, b := resolved(path), resolved(self)
	if a != b && filepath.Join(a, "Contents", "MacOS", filepath.Base(b)) != b {
		return "", fmt.Errorf("the code that connected is %s, not this program (%s)", a, b)
	}
	return path, nil
}
