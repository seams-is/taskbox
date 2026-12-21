// Package run runs other programs (run.ts realRun): by full path, with an empty environment plus a fixed PATH and
// TERM, so nothing from the caller's environment reaches them. No input unless given whole. Output is capped and
// every run has a time limit.
package run

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"os/exec"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/seams-is/taskbox/go/internal/copy"
)

// Env is what a program run here gets (run.ts ENV).
var Env = []string{"PATH=/usr/bin:/bin:/usr/sbin:/sbin", "TERM=dumb"}

// Extra is the only settings a run may add (run.ts EXTRA): ssh-keygen's security key provider and askpass, HOME,
// and gh's token and config folder.
var Extra = []string{"SSH_SK_PROVIDER", "HOME", "GH_TOKEN", "GH_CONFIG_DIR", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE"}

// StreamLineMax is the longest line OnLine is given; a longer one is dropped (run.ts STREAM_LINE_MAX).
const StreamLineMax = 1_100_000

// Options is run.ts RunOptions.
type Options struct {
	LimitMs  int64
	MaxBytes int
	Stdin    []byte
	Env      map[string]string
	Cwd      string
	OnLine   func(line string)
}

// Result is run.ts RunResult. Code is nil when the program was killed (timed out, too big) or never started.
type Result struct {
	Code     *int
	Stdout   string
	Stderr   string
	TimedOut bool
	TooBig   bool
}

// Exit is the exit code, or -1 for none (run.ts's null).
func (r Result) Exit() int {
	if r.Code == nil {
		return -1
	}
	return *r.Code
}

// Ok is an exit of 0.
func (r Result) Ok() bool { return r.Code != nil && *r.Code == 0 }

// Runner runs a program: Real, or a test's fake. err is a refused argv (not a full path, a setting not in Extra);
// a program that couldn't start is a Result with no Code and why in Stderr, as Bun's spawn error is caught.
type Runner func(argv []string, o Options) (Result, error)

type capped struct {
	b    bytes.Buffer
	max  int
	over func()
}

func (c *capped) Write(p []byte) (int, error) {
	if c.max > 0 && c.b.Len()+len(p) > c.max {
		c.b.Write(p[:c.max-c.b.Len()])
		if c.over != nil {
			c.over()
			c.over = nil
		}
		return len(p), nil
	}
	c.b.Write(p)
	return len(p), nil
}

// Real runs the program for real.
func Real(argv []string, o Options) (Result, error) {
	if len(argv) == 0 || !strings.HasPrefix(argv[0], "/") {
		return Result{}, errors.New(copy.Say("run.full-path"))
	}
	env := slices.Clone(Env)
	for k, v := range o.Env {
		if !slices.Contains(Extra, k) {
			return Result{}, errors.New(copy.Say("run.setting"))
		}
		env = append(env, k+"="+v)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cmd := exec.CommandContext(ctx, argv[0], argv[1:]...)
	cmd.Env = env
	cmd.Dir = o.Cwd
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGKILL) }
	if o.Stdin != nil {
		cmd.Stdin = bytes.NewReader(o.Stdin)
	}
	var tooBig, timedOut bool
	out := &capped{max: o.MaxBytes, over: func() { tooBig = true; cancel() }}
	errOut := &capped{max: 64_000}
	cmd.Stderr = errOut
	var lines io.ReadCloser
	if o.OnLine != nil {
		lines, _ = cmd.StdoutPipe()
	} else {
		cmd.Stdout = out
	}
	if err := cmd.Start(); err != nil {
		return Result{Stderr: err.Error()}, nil
	}
	if o.LimitMs > 0 {
		t := time.AfterFunc(time.Duration(o.LimitMs)*time.Millisecond, func() { timedOut = true; cancel() })
		defer t.Stop()
	}
	if lines != nil {
		r := bufio.NewReaderSize(lines, 64*1024)
		var part []byte
		dropping := false
		for {
			chunk, err := r.ReadSlice('\n')
			part = append(part, chunk...)
			if err == bufio.ErrBufferFull {
				if len(part) > StreamLineMax {
					part, dropping = part[:0], true
				}
				continue
			}
			if err != nil {
				if len(part) > 0 && !dropping {
					o.OnLine(string(part))
				}
				break
			}
			if !dropping {
				o.OnLine(string(part[:len(part)-1]))
			}
			part, dropping = part[:0], false
		}
	}
	err := cmd.Wait()
	res := Result{Stdout: out.b.String(), Stderr: errOut.b.String(), TimedOut: timedOut, TooBig: tooBig}
	if timedOut || tooBig {
		return res, nil
	}
	code := 0
	if err != nil {
		var x *exec.ExitError
		if !errors.As(err, &x) || x.ExitCode() < 0 {
			return res, nil
		}
		code = x.ExitCode()
	}
	res.Code = &code
	return res, nil
}
