package hostwork

import (
	"bytes"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
)

// Procs is the part of work/proc.ts that host work needs: start a process, wait for it, read its lines. Tests give a
// fake; nothing here inherits the agent's environment, so each child gets only what it is given.
type Procs interface {
	Run(o RunOpts) RunOut
}

// RunOpts is one run (proc.ts StartOpts with timeoutMs).
type RunOpts struct {
	Argv []string
	Env  map[string]string
	// Stdin is a file streamed in, then closed; "": none.
	Stdin string
	// Stdout: bytes, not lines, go straight to this file (an archive of outputs); "": kept as lines. Past StdoutMax
	// bytes (when it is above 0) the child is killed and the run says Over.
	Stdout    string
	StdoutMax int64
	TimeoutMs int64 // 0: none
}

// Exit is a code, or the name of the signal that ended the process (Signal "KILL", no "SIG").
type Exit struct {
	Code   int
	Signal string
}

// RunOut is how a run ended. Stdout and Stderr are the last KeptOutputMax of each.
type RunOut struct {
	Exit   Exit
	Ok     bool
	Stdout string
	Stderr string
	Over   bool // stdout went to a file and passed its max
}

// KeptOutputMax is what taskbox keeps of one command's stdout and stderr: the last of it (limits.ts).
const KeptOutputMax = 1 << 20

const lineMax = 64 * 1024

// Kept holds the last max bytes of a stream's lines: a guest that prints without end can't fill the agent's memory.
type Kept struct {
	all   []string
	from  int
	bytes int
	max   int
}

func NewKept(max int) *Kept { return &Kept{max: max} }

func (k *Kept) Push(l string) {
	k.all = append(k.all, l)
	k.bytes += len(l) + 1
	for k.bytes > k.max && k.from < len(k.all)-1 {
		k.bytes -= len(k.all[k.from]) + 1
		k.from++
	}
	if k.from > 1024 && k.from*2 > len(k.all) {
		k.all = append([]string(nil), k.all[k.from:]...)
		k.from = 0
	}
}

func (k *Kept) Text() string { return strings.Join(k.all[k.from:], "\n") }

// Lines reads a stream's lines, a bare CR ending one too (Tart rewrites its progress line with one), and gives each to
// keep. A line is cut at 64 KB.
func Lines(r io.Reader, keep *Kept) {
	var buf []byte
	chunk := make([]byte, 32*1024)
	for {
		n, err := r.Read(chunk)
		c := chunk[:n]
		for i := range c {
			if c[i] == '\r' && (i+1 == len(c) || c[i+1] != '\n') {
				c[i] = '\n'
			}
		}
		buf = append(buf, c...)
		for {
			i := bytes.IndexByte(buf, '\n')
			if i < 0 {
				break
			}
			keep.Push(string(buf[:min(i, lineMax)]))
			buf = buf[i+1:]
		}
		if len(buf) > lineMax {
			buf = buf[:lineMax]
		}
		if err != nil {
			break
		}
	}
	if len(buf) > 0 {
		keep.Push(string(buf))
	}
}

// CopyCapped writes r to w until max bytes: past it, over is called once and the rest is read and dropped. It says
// whether it passed.
func CopyCapped(r io.Reader, w io.Writer, max int64, over func()) bool {
	var n int64
	passed := false
	chunk := make([]byte, 32*1024)
	for {
		k, err := r.Read(chunk)
		if k > 0 && !passed {
			if n += int64(k); n > max {
				passed = true
				over()
			} else {
				w.Write(chunk[:k])
			}
		}
		if err != nil {
			return passed
		}
	}
}

// RealProcs runs real processes. After is the clock's timer (agent.Clock.After).
type RealProcs struct {
	After func(ms int64, f func()) (cancel func())
}

var signals = map[syscall.Signal]string{
	syscall.SIGHUP: "HUP", syscall.SIGINT: "INT", syscall.SIGQUIT: "QUIT", syscall.SIGABRT: "ABRT", syscall.SIGKILL: "KILL",
	syscall.SIGSEGV: "SEGV", syscall.SIGPIPE: "PIPE", syscall.SIGALRM: "ALRM", syscall.SIGTERM: "TERM", syscall.SIGBUS: "BUS",
}

func signalName(s syscall.Signal) string {
	if n, ok := signals[s]; ok {
		return n
	}
	return s.String()
}

func (p RealProcs) Run(o RunOpts) RunOut {
	if os.Getenv("TASKBOX_TEST") == "1" && os.Getenv("TASKBOX_REAL_TART") != "1" {
		panic("real processes were started inside a unit test") // not copy: only a unit test sees it
	}
	failedStart := func(err error) RunOut { return RunOut{Exit: Exit{Code: -1}, Stderr: err.Error()} }
	cmd := exec.Command(o.Argv[0], o.Argv[1:]...)
	for k, v := range o.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	if cmd.Env == nil {
		cmd.Env = []string{}
	}
	if o.Stdin != "" {
		in, err := os.Open(o.Stdin)
		if err != nil {
			return failedStart(err)
		}
		defer in.Close()
		cmd.Stdin = in
	}
	var outFile *os.File
	if o.Stdout != "" {
		f, err := os.OpenFile(o.Stdout, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
		if err != nil {
			return failedStart(err)
		}
		defer f.Close()
		outFile = f
	}
	capped := outFile != nil && o.StdoutMax > 0
	outKeep, errKeep := NewKept(KeptOutputMax), NewKept(KeptOutputMax)
	var errPipe, outPipe io.ReadCloser
	var err error
	if errPipe, err = cmd.StderrPipe(); err != nil {
		return failedStart(err)
	}
	if outFile == nil || capped {
		if outPipe, err = cmd.StdoutPipe(); err != nil {
			return failedStart(err)
		}
	} else {
		cmd.Stdout = outFile // the child writes the file itself
	}
	if err := cmd.Start(); err != nil {
		return failedStart(err)
	}
	var over bool
	var mu sync.Mutex
	kill := func() { _ = cmd.Process.Signal(syscall.SIGKILL) }
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); Lines(errPipe, errKeep) }()
	if outPipe != nil {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if capped {
				CopyCapped(outPipe, outFile, o.StdoutMax, func() { mu.Lock(); over = true; mu.Unlock(); kill() })
			} else {
				Lines(outPipe, outKeep)
			}
		}()
	}
	if o.TimeoutMs > 0 && p.After != nil {
		defer p.After(o.TimeoutMs, kill)()
	}
	wg.Wait()
	werr := cmd.Wait()
	exit := Exit{}
	if werr != nil {
		var x *exec.ExitError
		if !errors.As(werr, &x) {
			exit.Code = -1
		} else if ws, ok := x.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
			exit.Signal = signalName(ws.Signal())
		} else {
			exit.Code = x.ExitCode()
		}
	}
	mu.Lock()
	defer mu.Unlock()
	return RunOut{Exit: exit, Ok: !over && exit.Signal == "" && exit.Code == 0, Stdout: outKeep.Text(), Stderr: errKeep.Text(), Over: over}
}
