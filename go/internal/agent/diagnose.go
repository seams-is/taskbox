package agent

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/seams-is/taskbox/go/internal/js"
)

// taskbox's own log (diagnose.ts): one JSON object a line, {"time", "level", "msg", ...attrs}, its time first so a
// read by time needs no parse. Every secret is cut out as it is written, the live values known gives included. Its
// folder only this account opens (0700) and the file only it reads (0600); past LogRotateBytes the file moves to
// agent.log.1, replacing the one before.

const (
	LogMax         = 64 * 1024 // the most of the log one answer carries: it crosses to a paired Mac whole
	scanMax        = 4 * 1024 * 1024
	LogRotateBytes = 8 * 1024 * 1024
)

var levels = []string{"info", "warn", "error", "bug"}

// AgentLog writes the log at file. Safe from any goroutine.
func AgentLog(file string, now func() int64, known func() []string, maxBytes int64) Log {
	if maxBytes == 0 {
		maxBytes = LogRotateBytes
	}
	os.MkdirAll(filepath.Dir(file), 0o700)
	os.Chmod(filepath.Dir(file), 0o700)
	var size int64
	if os.Chmod(file, 0o600) == nil {
		if st, err := os.Stat(file); err == nil {
			size = st.Size()
		}
	}
	var mu sync.Mutex
	return func(msg, level string, attrs js.Obj) {
		if level == "" {
			level = "info"
		}
		var k []string
		if known != nil {
			k = known()
		}
		o := js.Obj{{K: "time", V: isoStamp(now())}, {K: "level", V: level}, {K: "msg", V: Scrub(msg, k)}}
		for _, kv := range attrs {
			if kv.K == "time" || kv.K == "level" || kv.K == "msg" {
				continue
			}
			if s, ok := kv.V.(string); ok {
				kv.V = Scrub(s, k)
			}
			o = append(o, kv)
		}
		text := append(js.Marshal(o), '\n')
		mu.Lock()
		defer mu.Unlock()
		if size > 0 && size+int64(len(text)) > maxBytes {
			os.Rename(file, file+".1")
			size = 0
		}
		f, err := os.OpenFile(file, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
		if err != nil {
			return
		}
		f.Write(text)
		f.Close()
		size += int64(len(text))
	}
}

var isoRe = regexp.MustCompile(`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$`)

type logLine struct {
	time  string
	level string
	msg   string
	attrs js.Obj
}

func lineOf(l string) logLine {
	if strings.HasPrefix(l, "{") {
		if o, ok := orderedObject([]byte(l)); ok {
			var x logLine
			has := false
			for _, kv := range o {
				raw := kv.V.(json.RawMessage)
				switch kv.K {
				case "time":
					var t string
					if isString(raw) && json.Unmarshal(raw, &t) == nil && isoRe.MatchString(t) {
						x.time = t
					}
				case "level":
					json.Unmarshal(raw, &x.level)
				case "msg":
					has = isString(raw) && json.Unmarshal(raw, &x.msg) == nil
				default:
					x.attrs = append(x.attrs, kv)
				}
			}
			if has {
				if !slices.Contains(levels, x.level) {
					x.level = "info"
				}
				return x
			}
		}
	}
	if sp := strings.Index(l, " "); sp > 0 && isoRe.MatchString(l[:sp]) {
		return logLine{time: l[:sp], level: "info", msg: l[sp+1:]}
	}
	return logLine{level: "info", msg: l}
}

// LogLines is the log's lines as a person reads them ("ISO msg", how bad when it isn't just news), or, json, each a
// JSON line, an older text line made one.
func LogLines(text string, asJSON bool) string {
	if text == "" {
		return text
	}
	lines := strings.Split(text, "\n")
	for i, l := range lines {
		if l == "" {
			continue
		}
		x := lineOf(l)
		if asJSON {
			o := js.Obj{}
			if x.time != "" {
				o = append(o, js.KV{K: "time", V: x.time})
			}
			o = append(o, js.KV{K: "level", V: x.level}, js.KV{K: "msg", V: x.msg})
			lines[i] = string(js.Marshal(append(o, x.attrs...)))
			continue
		}
		tag := ""
		if x.level != "info" && !strings.HasPrefix(x.msg, x.level+":") {
			tag = x.level + ": "
		}
		t := ""
		if x.time != "" {
			t = x.time + " "
		}
		lines[i] = t + tag + x.msg
	}
	return strings.Join(lines, "\n")
}

// LogWant is a read of the log: its last Lines, its lines Since a time, or what came after Offset (a follow).
type LogWant struct {
	Lines  *int
	Since  *int64
	Offset *int64
}

// LogRead is whole lines, the offset after them, and whether older lines in the window were left out.
type LogRead struct {
	Text string `json:"text"`
	End  int64  `json:"end"`
	Cut  bool   `json:"cut,omitempty"`
}

func wholeLines(file string, from, maxN int64) (string, int64) {
	f, err := os.Open(file)
	if err != nil {
		return "", from
	}
	defer f.Close()
	b := make([]byte, maxN)
	n, _ := f.ReadAt(b, from)
	b = b[:n]
	end := 0
	if nl := bytes.LastIndexByte(b, '\n'); nl >= 0 {
		end = nl + 1
	} else if int64(n) == maxN {
		end = n
	}
	return string(b[:end]), from + int64(end)
}

const isoT = `\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z`

var timedRe = regexp.MustCompile(`^(?:\{"time":"(` + isoT + `)"|(` + isoT + `) )`)

func timeOf(line string) (int64, bool) {
	m := timedRe.FindStringSubmatch(line)
	if m == nil {
		return 0, false
	}
	t := m[1]
	if t == "" {
		t = m[2]
	}
	return parseISO(t)
}

// ReadLog reads the log's last lines, its lines since a time, or what came after an offset, as the file holds them,
// any secret cut out again.
func ReadLog(file string, want LogWant, known []string) LogRead {
	r := readRaw(file, want)
	r.Text = Scrub(r.Text, known)
	return r
}

func readRaw(file string, want LogWant) LogRead {
	st, err := os.Stat(file)
	if err != nil {
		return LogRead{}
	}
	size := st.Size()
	if want.Offset != nil {
		from := *want.Offset
		if from > size {
			from = 0 // a new file starts again at 0
		}
		text, end := wholeLines(file, from, LogMax)
		return LogRead{Text: text, End: end}
	}
	window := int64(scanMax)
	if want.Lines != nil {
		window = LogMax
	}
	start := max(0, size-window)
	text, end := wholeLines(file, start, size-start)
	all := strings.Split(text, "\n")
	all = all[:len(all)-1] // after the last newline
	if start > 0 && len(all) > 0 {
		all = all[1:] // a part line
	}
	from, cut := 0, false
	if want.Lines != nil {
		from = max(0, len(all)-*want.Lines)
	} else {
		from = -1
		for i, l := range all {
			if t, ok := timeOf(l); ok && t >= *want.Since {
				from = i
				break
			}
		}
		if from < 0 {
			return LogRead{End: end}
		}
		cut = from == 0 && start > 0
	}
	lines := all[from:]
	for len(lines) > 1 && len(strings.Join(lines, "\n")) > LogMax {
		lines = lines[(len(lines)+7)/8:]
		cut = true
	}
	return LogRead{Text: strings.Join(lines, "\n"), End: end, Cut: cut}
}
