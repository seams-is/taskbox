//go:build darwin

// taskbox in Go: the command line (go/internal/cli), joined to this Mac as bin.ts joins it. Stage 2 of the port
// from TypeScript: taskbox agent run is the background process in Go (go/internal/service), and this binary isn't
// shipped until it has the work executors too. It speaks the same socket protocol as the TypeScript CLI.
package main

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/seams-is/taskbox/go/internal/cli"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/security"
	"github.com/seams-is/taskbox/go/internal/service"
	"github.com/seams-is/taskbox/go/internal/shell"
)

// version is SHELL_VERSION (src/shell/service.ts), set by go/build.sh with -ldflags -X, read with app/build.sh's sed.
var version = ""

const selfTest = `usage: taskbox self-test caller team | =REQUIREMENT
  connect to itself over a local socket and run the caller check on its own code signature: against
  taskbox's Developer ID team, or a requirement in codesign's language
`

// testIO is the tests' Io, in a build with the testhooks tag only (testio.go); nil in every other build.
var testIO func() (cli.Io, bool)

// testAgent runs one test Mac's agent over the test's pipes (test/go-agent.ts), in a build with the testhooks tag
// only (testagent.go); nil in every other build.
var testAgent func() bool

func main() {
	argv := os.Args[1:]
	// Stage 0's proof of the caller check (go/stage0-proof.sh, release.yml): not a command a person types.
	if len(argv) > 0 && argv[0] == "self-test" {
		os.Exit(selfTestCaller(argv))
	}
	// A command that broke is a bug: said, with where to report it, and exit 1 as the TypeScript CLI's crash does.
	defer func() {
		if x := recover(); x != nil {
			fmt.Fprintln(os.Stderr, copy.Say("bin.broke-off", "why", fmt.Sprint(x)))
			os.Stderr.Write(debug.Stack())
			os.Exit(1)
		}
	}()
	if testAgent != nil && testAgent() {
		return
	}
	if testIO != nil {
		if io, ok := testIO(); ok {
			os.Exit(cli.Main(argv, io))
		}
	}
	home, _ := os.UserHomeDir()
	exe, _ := os.Executable()
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	// A release copy outside /Applications does nothing: no agent, no command. A dev build runs anywhere.
	if shell.Dev != "true" {
		if stray := shell.Misplaced(exe, home); stray != "" {
			fmt.Fprintln(os.Stderr, stray)
			os.Exit(1)
		}
	}
	if len(argv) >= 2 && argv[0] == "agent" && argv[1] == "run" {
		os.Exit(service.RunAgent(exe, version))
	}
	os.Exit(cli.Main(argv, realIO(home, exe)))
}

func realIO(home, exe string) cli.Io {
	paths := shell.PathsFor(home)
	var stdin *bufio.Reader
	out := bufio.NewWriter(os.Stdout)
	io := cli.Io{
		Call: func(req js.Obj) cli.Reply { return shell.Ask(paths.Socket, req) },
		Stream: func(req js.Obj, onLine func(cli.Reply) bool) {
			if err := shell.Request(paths.Socket, req, onLine); err != nil {
				onLine(shell.Failed(err))
			}
		},
		Out: func(l string) { out.WriteString(l); out.WriteByte('\n'); out.Flush() },
		Err: func(l string) { out.Flush(); fmt.Fprintln(os.Stderr, l) },
		TTY: isatty(0) && isatty(1),
		Prompt: func(q string) string {
			out.WriteString(q)
			out.Flush()
			if stdin == nil {
				stdin = bufio.NewReader(os.Stdin)
			}
			l, _ := stdin.ReadString('\n')
			return strings.TrimSuffix(strings.TrimSuffix(l, "\n"), "\r")
		},
		Sleep: func(ms int64) { time.Sleep(time.Duration(ms) * time.Millisecond) },
		Folder: func(p string) (string, bool) {
			st, err := os.Stat(p)
			if err != nil || !st.IsDir() {
				return "", false
			}
			abs, err := filepath.Abs(p)
			return abs, err == nil
		},
		Env: os.LookupEnv,
		// Over ssh, or this account isn't the one logged in at the screen (/dev/console is that account's).
		Screen: func() bool {
			var st syscall.Stat_t
			return os.Getenv("SSH_CONNECTION") == "" && syscall.Stat("/dev/console", &st) == nil && int(st.Uid) == os.Getuid()
		},
		Version: version,
		Pack: func(dir *string) (*cli.Packed, string) {
			cwd, _ := os.Getwd()
			return shell.Pack(cwd, dir)
		},
		Upload: func(req js.Obj, file string) cli.Reply { return shell.Send(paths.Socket, req, file) },
		Unpack: shell.Unpack,
		Now:    func() int64 { return time.Now().UnixMilli() },
		Pid:    os.Getpid(),
	}
	// taskbox start: Taskbox.app starts the background process, so open it and wait for the socket, at most 30 s.
	io.Start = func() string {
		if why := shell.StartViaApp(shell.StartApp(exe, home)); why != "" {
			return why
		}
		for range 60 {
			if shell.Answers(paths.Socket, js.Obj{{K: "op", V: "view"}}) {
				return ""
			}
			time.Sleep(500 * time.Millisecond)
		}
		return copy.Say("bin.no-answer", "log", paths.Log)
	}
	return io
}

// isatty is whether fd is a terminal: TIOCGETA answers only for one.
func isatty(fd uintptr) bool {
	var t syscall.Termios
	_, _, e := syscall.Syscall(syscall.SYS_IOCTL, fd, syscall.TIOCGETA, uintptr(unsafe.Pointer(&t)))
	return e == 0
}

func selfTestCaller(a []string) int {
	if len(a) != 3 || a[1] != "caller" || (a[2] != "team" && !strings.HasPrefix(a[2], "=")) {
		fmt.Fprint(os.Stderr, selfTest)
		return 2
	}
	req := strings.TrimPrefix(a[2], "=")
	if a[2] == "team" {
		req = security.TeamRequirement
	}
	path, err := security.CheckSelf(req)
	if err != nil {
		fmt.Fprintf(os.Stderr, "caller check failed (%s): %v\n", runtime.GOARCH, err)
		return 1
	}
	fmt.Printf("caller check passed (%s): %s meets %s\n", runtime.GOARCH, path, req)
	return 0
}
