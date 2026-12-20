package cli

import (
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

func say(id string, kv ...any) string { return copy.Say(id, kv...) }

// NotRunning is what every command that needs the background process says while it's stopped (quit, or not
// started yet).
func NotRunning() string { return say("cli.not-running") }

// flag is a flag's value as typed: a word (--since 1h), or set alone (--json).
type flag struct {
	str  string
	set  bool // --json: true, with no value
	seen bool
}

// flags keeps the order flags were typed in, as a JavaScript object's keys do.
type flags struct {
	m     map[string]flag
	order []string
}

func (f flags) get(k string) flag { return f.m[k] }

// True is flags[k] === true.
func (f flags) True(k string) bool { return f.m[k].set }

// Str is flags[k] when it is a word.
func (f flags) Str(k string) (string, bool) { v := f.m[k]; return v.str, v.seen && !v.set }

// Has is flags[k] !== undefined.
func (f flags) Has(k string) bool { return f.m[k].seen }

// Truthy is flags[k] as JavaScript tests it: set, or a word that isn't empty.
func (f flags) Truthy(k string) bool { v := f.m[k]; return v.set || v.str != "" }

// text is String(flags[k]).
func (f flags) text(k string) string {
	v := f.m[k]
	switch {
	case !v.seen:
		return "undefined"
	case v.set:
		return "true"
	}
	return v.str
}

// keys is Object.keys(flags): words that are array indexes first, in number order, then the rest as typed.
func (f flags) keys() []string {
	var idx, rest []string
	for _, k := range f.order {
		if isIndex(k) {
			idx = append(idx, k)
		} else {
			rest = append(rest, k)
		}
	}
	sort.SliceStable(idx, func(i, j int) bool {
		a, _ := strconv.ParseUint(idx[i], 10, 64)
		b, _ := strconv.ParseUint(idx[j], 10, 64)
		return a < b
	})
	return append(idx, rest...)
}

func isIndex(k string) bool {
	if k == "0" {
		return true
	}
	if k == "" || k[0] < '1' || k[0] > '9' {
		return false
	}
	n, err := strconv.ParseUint(k, 10, 64)
	return err == nil && n < 1<<32-1
}

// Flag is what a command takes. A flag with an arg takes a value (--since 1h); required ones show before the
// arguments.
type Flag struct {
	Name     string
	Arg      string
	Required bool
	Hidden   bool // accepted, and left out of the help
}

// Command is one row of the table that holds every command: its name, arguments, flags, help line and handler.
type Command struct {
	Name    string // "status", or two words for a sub-command: "job list"
	Args    string // the words it takes, as help shows them: "[MAC]"
	Max     int    // how many words it takes after its name; more are refused. -1: the handler says
	Flags   []Flag
	Takes   string // "" none, "yes": takes -- COMMAND..., "optional"
	Group   int    // help puts a blank line between groups
	Help    func() string
	More    []more // other ways to use it, as extra help rows
	Hidden  bool   // not in the help, and its flags aren't checked: it only says what to type
	Here    bool   // acts on this Mac only: a word after it is refused, saying so
	Run     func(c *ctx) int
	flagSet map[string]bool
}

type more struct {
	usage string
	help  func() string
}

var jsonFlag = Flag{Name: "json"}

func sentence(text string) string { return text + "." }

// indent sets a line printed under another in two spaces.
func indent(line string) string { return "  " + line }

func flagText(f Flag) string {
	if f.Arg != "" {
		return "--" + f.Name + " " + f.Arg
	}
	return "--" + f.Name
}

// UsageOf is a command's usage, as the help and a refusal show it: taskbox log [MAC] [--since 1h] [--follow] [--json].
func UsageOf(c *Command) string {
	parts := []string{"taskbox", c.Name}
	var shown []Flag
	for _, f := range c.Flags {
		if !f.Hidden {
			shown = append(shown, f)
		}
	}
	for _, f := range shown {
		if f.Required {
			parts = append(parts, flagText(f))
		}
	}
	if c.Args != "" {
		parts = append(parts, c.Args)
	}
	for _, f := range shown {
		if !f.Required {
			parts = append(parts, "["+flagText(f)+"]")
		}
	}
	switch c.Takes {
	case "optional":
		parts = append(parts, "[-- COMMAND...]")
	case "yes":
		parts = append(parts, "-- COMMAND...")
	}
	return strings.Join(parts, " ")
}

var wordRe = regexp.MustCompile(`\[[^\]]*\]|[^\t\n\v\f\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}]+`)

// wrap breaks text into lines of at most width, between words; a [bracketed flag] is one word.
func wrap(text string, width int) []string {
	var lines []string
	for _, w := range wordRe.FindAllString(text, -1) {
		if last := len(lines) - 1; last >= 0 && js.Len(lines[last])+1+js.Len(w) <= width {
			lines[last] += " " + w
		} else {
			lines = append(lines, w)
		}
	}
	return lines
}

const helpCol = 41

// helpRows is a command's usage and its line, as the help shows them.
func helpRows(usage, help string) []string {
	words := wrap(help, 100-helpCol)
	first := "undefined"
	if len(words) > 0 {
		first = words[0]
	}
	pad := strings.Repeat(" ", helpCol)
	var out []string
	if js.Len(usage)+2 < helpCol {
		out = append(out, "  "+js.PadEnd(usage, helpCol-3)+" "+first)
		for _, l := range words[min(1, len(words)):] {
			out = append(out, pad+l)
		}
		return out
	}
	// A usage too long for a line goes on to the next, set in.
	for i, l := range wrap(usage, 96) {
		if i > 0 {
			out = append(out, "      "+l)
		} else {
			out = append(out, "  "+l)
		}
	}
	for _, l := range words {
		out = append(out, pad+l)
	}
	return out
}

func usageText() string {
	out := append(wrap(say("cli.help.intro"), 90), "")
	group := 0
	for _, c := range commands() {
		if c.Hidden {
			continue
		}
		if group != 0 && c.Group != group {
			if group == 4 {
				out = append(out, "  "+say("cli.help.approving"))
			}
			out = append(out, "")
		}
		group = c.Group
		out = append(out, helpRows(UsageOf(c), c.Help())...)
		for _, m := range c.More {
			out = append(out, helpRows(m.usage, m.help())...)
		}
	}
	return strings.Join(out, "\n")
}

// Usage is the help, from the table.
func Usage() string { return usageText() }

type args struct {
	words   []string
	flags   flags
	command []string
	dashes  bool // -- was typed (command may still be empty)
}

func valueFlags() map[string]bool {
	out := map[string]bool{}
	for _, c := range commands() {
		for _, f := range c.Flags {
			if f.Arg != "" {
				out[f.Name] = true
			}
		}
	}
	return out
}

// parse reads the words, the flags and what follows --. A flag that takes a value reads it before the command is
// known: every command's value flags count.
func parse(argv []string) args {
	a := args{flags: flags{m: map[string]flag{}}}
	valued := valueFlags()
	for i := 0; i < len(argv); i++ {
		w := argv[i]
		if w == "--" {
			a.command = append([]string{}, argv[i+1:]...)
			a.dashes = true
			return a
		}
		if strings.HasPrefix(w, "--") {
			// "k=v=w".split("=", 2) is ["k", "v"]: what is after a second = is dropped, as in TypeScript.
			parts := strings.Split(w[2:], "=")
			k := parts[0]
			var v flag
			switch {
			case len(parts) > 1:
				v = flag{str: parts[1], seen: true}
			case valued[k]:
				i++
				if i < len(argv) {
					v = flag{str: argv[i], seen: true}
				} else {
					v = flag{seen: true}
				}
			default:
				v = flag{set: true, seen: true}
			}
			if _, ok := a.flags.m[k]; !ok {
				a.flags.order = append(a.flags.order, k)
			}
			a.flags.m[k] = v
		} else {
			a.words = append(a.words, w)
		}
	}
	return a
}

// The words a LIST takes, in the order taskbox offer says them back.
var offerKeys = []struct{ word, key string }{{"vm", "vm"}, {"host", "host"}, {"github", "github"}, {"no-secrets", "noSecrets"}, {"private", "private"}, {"diagnostics", "diagnostics"}}

// offersOf reads a LIST of offers; why it can't, as the second value.
func offersOf(list string) (engine.Offers, string) {
	var o engine.Offers
	if list == "none" {
		return o, ""
	}
	for _, w := range strings.Split(list, ",") {
		w = js.Trim(w)
		found := false
		for _, k := range offerKeys {
			if k.word == w {
				setOffer(&o, k.key)
				found = true
			}
		}
		if !found {
			return o, say("cli.offer.unknown", "word", w)
		}
	}
	return o, ""
}

func setOffer(o *engine.Offers, key string) {
	switch key {
	case "vm":
		o.Vm = true
	case "host":
		o.Host = true
	case "github":
		o.Github = true
	case "noSecrets":
		o.NoSecrets = true
	case "private":
		o.Private = true
	case "diagnostics":
		o.Diagnostics = true
	}
}

func offerOn(o engine.Offers, key string) bool {
	switch key {
	case "vm":
		return o.Vm
	case "host":
		return o.Host
	case "github":
		return o.Github
	case "noSecrets":
		return o.NoSecrets
	case "private":
		return o.Private
	case "diagnostics":
		return o.Diagnostics
	}
	return false
}

// offersJSON is an Offers as TypeScript builds one: the four always, private and diagnostics when set.
func offersJSON(o engine.Offers) js.Obj {
	out := js.Obj{{K: "vm", V: o.Vm}, {K: "host", V: o.Host}, {K: "github", V: o.Github}, {K: "noSecrets", V: o.NoSecrets}}
	if o.Private {
		out = append(out, js.KV{K: "private", V: true})
	}
	if o.Diagnostics {
		out = append(out, js.KV{K: "diagnostics", V: true})
	}
	return out
}

// closest is the name a mistyped word was most likely meant as: one or two letters off (one in a short word),
// swapped letters counting one; none when two are as close.
func closest(word string, names []string) string {
	off := func(a, b []uint16) int {
		d := make([][]int, len(a)+1)
		for i := range d {
			d[i] = make([]int, len(b)+1)
			for j := range d[i] {
				switch {
				case i == 0:
					d[i][j] = j
				case j == 0:
					d[i][j] = i
				}
			}
		}
		for i := 1; i <= len(a); i++ {
			for j := 1; j <= len(b); j++ {
				c := 1
				if a[i-1] == b[j-1] {
					c = 0
				}
				d[i][j] = min(d[i-1][j]+1, d[i][j-1]+1, d[i-1][j-1]+c)
				if i > 1 && j > 1 && a[i-1] == b[j-2] && a[i-2] == b[j-1] {
					d[i][j] = min(d[i][j], d[i-2][j-2]+1)
				}
			}
		}
		return d[len(a)][len(b)]
	}
	w := utf16.Encode([]rune(word))
	limit := 2
	if len(w) <= 4 {
		limit = 1
	}
	type near struct {
		n string
		d int
	}
	var seen []string
	var ns []near
	for _, n := range names {
		if slices.Contains(seen, n) {
			continue
		}
		seen = append(seen, n)
		if d := off(w, utf16.Encode([]rune(n))); d <= limit {
			ns = append(ns, near{n, d})
		}
	}
	sort.SliceStable(ns, func(i, j int) bool { return ns[i].d < ns[j].d })
	if len(ns) > 0 && (len(ns) == 1 || ns[0].d < ns[1].d) {
		return ns[0].n
	}
	return ""
}

// find is the command a command line names: two words for a sub-command (job list), else one.
func find(words []string) *Command {
	two := strings.Join(words[:min(2, len(words))], " ")
	for _, c := range commands() {
		if c.Name == two {
			return c
		}
	}
	if len(words) == 0 {
		return nil
	}
	for _, c := range commands() {
		if c.Name == words[0] {
			return c
		}
	}
	return nil
}

// stop ends a command with a line said (Stop in TypeScript).
type stop struct{ why string }

// agentSkew is what's said when the background process answering isn't this version: after an install, it
// restarts once no work runs.
func agentSkew(r Reply, mine, who string) string {
	was := say("cli.skew-older")
	if v, ok := r.Str("agent"); ok {
		was = say("cli.skew-still", "version", v)
	}
	if due, ok := r.Str("restartDue"); ok && due == mine {
		return say("cli.skew-restarting", "was", was, "mine", mine)
	}
	return say("cli.skew-restart-later", "was", was, "who", who, "mine", mine)
}

// Main runs one command line and gives its exit status.
func Main(argv []string, io Io) (code int) {
	// Every line printed is made plain: a job's log and the words of other Macs reach the terminal as text.
	out, errf := io.Out, io.Err
	io.Out = func(l string) { out(Plain(l)) }
	if errf != nil {
		io.Err = func(l string) { errf(Plain(l)) }
	}
	// Said once, the first time an answer comes from another version (not in --json, whose lines are JSON only).
	if mine := io.Version; mine != "" && !slices.Contains(argv, "--json") {
		said := false
		check := func(r Reply) {
			agent, isStr := r.Str("agent")
			if said || (!r.Is("ok") && !r.has("agent")) || (isStr && agent == mine) {
				return
			}
			said = true
			io.Out(agentSkew(r, mine, say("cli.this-cli")))
		}
		call, stream := io.Call, io.Stream
		io.Call = func(req js.Obj) Reply { r := call(req); check(r); return r }
		io.Stream = func(req js.Obj, f func(Reply) bool) {
			stream(req, func(v Reply) bool { check(v); return f(v) })
		}
	}
	defer func() {
		if x := recover(); x != nil {
			s, ok := x.(stop)
			if !ok {
				panic(x)
			}
			io.Out(s.why)
			code = 1
		}
	}()
	return run(argv, io)
}

func run(argv []string, io Io) int {
	a := parse(argv)
	fail := func(why string) int { io.Out(why); return 1 }
	if len(a.words) == 0 && a.flags.True("version") {
		io.Out(versionText(io))
		return 0
	}
	if len(a.words) == 0 {
		io.Out(Usage())
		return 0
	}
	cmd := find(a.words)
	if cmd == nil {
		var names []string
		for _, c := range commands() {
			if !c.Hidden {
				names = append(names, strings.SplitN(c.Name, " ", 2)[0])
			}
		}
		n := ""
		if near := closest(a.words[0], names); near != "" {
			n = " " + say("cli.near", "word", "taskbox "+near)
		}
		return fail(say("cli.unknown-command", "cmd", a.words[0], "near", n) + "\n\n" + Usage())
	}
	// taskbox COMMAND --help: that command's usage and what it does.
	if a.flags.True("help") && !cmd.Hidden {
		io.Out(strings.Join(helpRows(UsageOf(cmd), cmd.Help()), "\n"))
		return 0
	}
	rest := a.words[len(strings.Split(cmd.Name, " ")):]
	if !cmd.Hidden {
		var bad string
		found := false
		for _, k := range a.flags.keys() {
			if !cmd.takes(k) {
				bad, found = k, true
				break
			}
		}
		if !found && a.dashes && cmd.Takes == "" {
			bad, found = "--", true
		}
		if found {
			n, f := "", "--"
			if bad != "--" {
				f = "--" + bad
				var names []string
				for _, fl := range cmd.Flags {
					if !fl.Hidden {
						names = append(names, fl.Name)
					}
				}
				if near := closest(bad, append(names, "help")); near != "" {
					n = " " + say("cli.near", "word", "--"+near)
				}
			}
			return fail(say("cli.bad-flag", "flag", f, "cmd", cmd.Name, "near", n, "usage", UsageOf(cmd)))
		}
		if cmd.Here && len(rest) > 0 {
			return fail(say("cli.acts-here", "cmd", cmd.Name, "mac", rest[0]))
		}
		if cmd.Max >= 0 && len(rest) > cmd.Max {
			return fail(say("cli.extra-arg", "word", rest[cmd.Max], "cmd", cmd.Name, "usage", UsageOf(cmd)))
		}
	}
	c := &ctx{io: io, rest: rest, flags: a.flags, command: a.command, dashes: a.dashes, cmd: cmd}
	return cmd.Run(c)
}

func (c *Command) takes(flag string) bool {
	for _, f := range c.Flags {
		if f.Name == flag {
			return true
		}
	}
	return false
}

func versionText(io Io) string {
	if io.Version != "" {
		return io.Version
	}
	return say("cli.unknown-version")
}

// ctx is the state a handler works with: what was typed, and the questions every command asks of the background
// process.
type ctx struct {
	io      Io
	rest    []string // the words after the command's name
	flags   flags
	command []string // the words after --
	dashes  bool
	cmd     *Command
}

func (c *ctx) now() int64 { return c.io.Now() }

func (c *ctx) fail(why string) int { c.io.Out(why); return 1 }

func (c *ctx) answer(r Reply, what string) int {
	if r.ok() {
		c.io.Out(what)
		return 0
	}
	return c.fail(whyOf(r))
}

// noMac: a word that was meant as a Mac is none this one knows.
func (c *ctx) noMac(name string) int { return c.fail(say("cli.no-mac", "mac", name)) }

// look: the person looks, so GitHub is read again in the background; what shows now is the last read, with its
// time (an agent too old for it says no; that's fine).
func (c *ctx) look() { c.io.Call(js.Obj{{K: "op", V: "recheck"}}) }

func (c *ctx) view() Reply {
	v := c.io.Call(js.Obj{{K: "op", V: "view"}})
	if !v.ok() {
		panic(stop{whyOf(v)})
	}
	return v
}

// mac is the machine a command acts on. on: the machine as typed (the background process resolves it); mid: its
// id, for the view's maps.
type mac struct {
	v       Reply
	on, mid string
	ws      []string
}

// macOf is the machine a command acts on: its last word, when that is this one or a ready paired one, by id or by
// a name only one has. A name two share is refused with their ids, so a command never lands on the wrong one.
func (c *ctx) macOf(ws []string) mac {
	v := c.view()
	if len(ws) == 0 || ws[len(ws)-1] == "" {
		return mac{v: v, ws: ws}
	}
	last := ws[len(ws)-1]
	view := viewOf(v)
	var peers []idName
	for _, p := range view.Peers {
		if p.Reach != "" || p.ID == last {
			peers = append(peers, idName{p.ID, p.Name})
		}
	}
	self := idName{v.String("id"), v.String("name")}
	hits := named(self, peers, last)
	if len(hits) > 1 {
		panic(stop{sameName(last, hits)})
	}
	if len(hits) == 0 {
		return mac{v: v, ws: ws}
	}
	if hits[0].id == self.id {
		return mac{v: v, ws: ws[:len(ws)-1]}
	}
	return mac{v: v, on: hits[0].name, mid: hits[0].id, ws: ws[:len(ws)-1]}
}

// send asks the background process to take an event, on another Mac when on names one.
func (c *ctx) send(event js.Obj, on string, extra ...js.KV) Reply {
	req := js.Obj{{K: "op", V: "command"}, {K: "event", V: event}}
	if on != "" {
		req = append(req, js.KV{K: "on", V: on})
	}
	return c.io.Call(append(req, extra...))
}

func onKV(on string) []js.KV {
	if on == "" {
		return nil
	}
	return []js.KV{{K: "on", V: on}}
}

func viewOf(v Reply) engine.View {
	var view engine.View
	if raw, ok := v.M["view"]; ok && !decodeInto(raw, &view) {
		panic(stop{say("bin.broke-off", "why", say("socket.not-json"))})
	}
	return view
}

// sortIndex puts whole-number keys in number order, as a JavaScript object keeps them.
func sortIndex(kvs []rawKV) {
	sort.SliceStable(kvs, func(i, j int) bool {
		a, _ := strconv.ParseUint(kvs[i].key, 10, 64)
		b, _ := strconv.ParseUint(kvs[j].key, 10, 64)
		return a < b
	})
}
