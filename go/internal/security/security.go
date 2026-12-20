// Package security says who is at the other end of the local socket, by the code signature of the process that
// connected: src/shell/security.ts's caller check, ported. The Security framework calls are in code_darwin.go
// (cgo); this file is the decision around them, testable with a fake.
package security

import (
	"fmt"
	"path/filepath"
)

// Team is the Developer ID team that signs taskbox's releases (src/shell/update/app.ts TEAM; a test keeps the two
// equal while both exist).
const Team = "SY8YRQ698D"

// TeamRequirement: Developer ID, issued by Apple to taskbox's team, without the bundle's identifier, which the
// engine inside the app doesn't share (security.ts TEAM_REQUIREMENT, in codesign's requirement language).
const TeamRequirement = `anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "` + Team + `"`

// The words, as src/copy/shell.ts has them, until the port generates Go's copy from that source.
func noCode(status int32) error {
	return fmt.Errorf("macOS couldn't read that process's code signature (OSStatus %d)", status)
}
func notSigned(status int32) error {
	return fmt.Errorf("it isn't signed by taskbox's developer (OSStatus %d)", status)
}

var (
	errNoApp   = fmt.Errorf("this taskbox isn't inside Taskbox.app")
	errNoToken = fmt.Errorf("macOS didn't say which process connected")
)

func elsewhere(path, app string) error {
	return fmt.Errorf("%s is signed by taskbox's developer but isn't the program of %s, the Taskbox.app taskbox runs from", path, app)
}

// CodeFunc is CodeOf's shape: where the code behind an audit token is on disk, if it is valid and meets the
// requirement.
type CodeFunc func(token []byte, requirement string) (string, error)

// CallerCheck says why the process that connected isn't Taskbox.app, the app this agent runs inside, signed by
// taskbox's team; nil when it is. Its CLI (Contents/Helpers/taskbox) doesn't count, though signed the same. A dev
// build's app is the explicit stand-in (standIn): nothing is checked. A release that isn't inside an app takes
// nobody.
func CallerCheck(app string, standIn bool, code CodeFunc) func(token []byte) error {
	if standIn {
		return func([]byte) error { return nil }
	}
	var ours []string
	if app != "" {
		ours = []string{resolved(app), resolved(filepath.Join(app, "Contents", "MacOS", "Taskbox"))}
	}
	return func(token []byte) error {
		if len(ours) == 0 {
			return errNoApp
		}
		if token == nil {
			return errNoToken
		}
		path, err := code(token, TeamRequirement)
		if err != nil {
			return err
		}
		p := resolved(path)
		for _, o := range ours {
			if p == o {
				return nil
			}
		}
		return elsewhere(path, app)
	}
}

// resolved is p with its symlinks followed (realpathSync), or p as it is when that fails.
func resolved(p string) string {
	if r, err := filepath.EvalSymlinks(p); err == nil {
		return r
	}
	return p
}
