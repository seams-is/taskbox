package shell

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
)

// env is what a program run here gets (run.ts ENV): a fixed PATH and TERM, nothing from the caller's environment.
var env = []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "TERM=dumb"}

// result is a run's exit code (-1: killed, as code null), and its output, capped.
type result struct {
	code           int
	stdout, stderr string
}

func (r result) codeText() string {
	if r.code < 0 {
		return "null"
	}
	return js.String(js.Marshal(r.code))
}

// capped keeps the first max bytes written to it.
type capped struct {
	b   bytes.Buffer
	max int
}

func (c *capped) Write(p []byte) (int, error) {
	if room := c.max - c.b.Len(); room > 0 {
		c.b.Write(p[:min(len(p), room)])
	}
	return len(p), nil
}

// run runs a program by its full path, with a time limit and its output capped; onLine gets stdout a line at a time.
func run(argv []string, limit time.Duration, maxBytes int, onLine func(string)) result {
	ctx, cancel := context.WithTimeout(context.Background(), limit)
	defer cancel()
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Env = env
	cmd.Stdin = nil
	out := &capped{max: maxBytes}
	errOut := &capped{max: maxBytes}
	cmd.Stderr = errOut
	var lines io.ReadCloser
	if onLine != nil {
		lines, _ = cmd.StdoutPipe()
	} else {
		cmd.Stdout = out
	}
	if err := cmd.Start(); err != nil {
		return result{code: -1, stderr: err.Error()}
	}
	if lines != nil {
		sc := bufio.NewScanner(lines)
		sc.Buffer(make([]byte, 0, 64*1024), 1_100_000)
		for sc.Scan() {
			onLine(sc.Text())
		}
		io.Copy(io.Discard, lines)
	}
	err := cmd.Wait()
	code := 0
	if err != nil {
		var x *exec.ExitError
		if errors.As(err, &x) && x.ExitCode() >= 0 {
			code = x.ExitCode()
		} else {
			code = -1
		}
	}
	return result{code: code, stdout: out.b.String(), stderr: errOut.b.String()}
}

const (
	codesign = "/usr/bin/codesign"
	openApp  = "/usr/bin/open"
)

// Dev is "true" in a dev build (-ldflags -X): its own app, folders and agent, as dev.ts says.
var Dev = "false"

// name is the folder name under Application Support and Logs (dev.ts NAME).
func name() string {
	if Dev == "true" {
		return "taskbox-dev"
	}
	return "taskbox"
}

// Paths are where the background process keeps its socket and log (store.ts pathsFor).
type Paths struct{ Socket, Log string }

// PathsFor is pathsFor(home).
func PathsFor(home string) Paths {
	return Paths{
		Socket: filepath.Join(home, "Library", "Application Support", name(), "agent.sock"),
		Log:    filepath.Join(home, "Library", "Logs", name(), "agent.log"),
	}
}

// installedApps: the copy in ~/Applications, and the one in /Applications (update/app.ts).
func installedApps(home string) []string {
	return []string{filepath.Join(home, "Applications", "Taskbox.app"), "/Applications/Taskbox.app"}
}

// installedApp is the installed app: the copy in ~/Applications when there is one, else /Applications'.
func installedApp(home string) string {
	if _, err := os.Stat(installedApps(home)[0]); err == nil {
		return installedApps(home)[0]
	}
	return installedApps(home)[1]
}

var inApp = regexp.MustCompile(`^(/.+\.app)/Contents/Helpers/taskbox$`)

// BundleOf is the app exe is the engine of, if it is one.
func BundleOf(exe string) string {
	if m := inApp.FindStringSubmatch(exe); m != nil {
		return m[1]
	}
	return ""
}

var teamRe = regexp.MustCompile(`(?m)^TeamIdentifier=(.+)$`)

// Misplaced is why the engine at exe (its real path) must not run, or "" when it may: a release runs only from
// Taskbox.app in ~/Applications or /Applications (placement.ts). One signed ad hoc, or a dev build, runs anywhere.
func Misplaced(exe, home string) string {
	app := BundleOf(exe)
	if app == "" {
		return ""
	}
	for _, a := range installedApps(home) {
		if a == app {
			return ""
		}
	}
	r := run([]string{codesign, "-dv", "--verbose=2", exe}, 30*time.Second, 64_000, nil)
	m := teamRe.FindStringSubmatch(r.stdout + "\n" + r.stderr)
	if m == nil {
		return ""
	}
	if t := js.Trim(m[1]); t == "" || t == "not set" { // not copy: codesign's own words
		return ""
	}
	return copy.Say("placement.elsewhere", "app", app)
}

// StartViaApp opens Taskbox.app in the background (launchagent.ts): on launch it registers the agent if it
// isn't, and macOS starts it. "" when it opened.
func StartViaApp(app string) string {
	if _, err := os.Stat(app); err != nil {
		return copy.Say("launch.no-app", "app", app)
	}
	r := run([]string{openApp, "-g", "-j", app}, 30*time.Second, 16_000, nil)
	if r.code != 0 {
		return copy.Say("launch.open-failed", "app", app, "code", r.codeText(), "why", js.Slice(js.Trim(r.stderr), 160))
	}
	return ""
}

// StartApp is the app taskbox start opens: a dev build's CLI opens its own app.
func StartApp(exe, home string) string {
	if Dev == "true" {
		return BundleOf(exe)
	}
	return installedApp(home)
}
