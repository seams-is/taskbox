package cli

import (
	"encoding/json"
	"strings"
	"sync"

	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

var (
	table     []*Command
	tableOnce sync.Once
)

// commands is the one table that holds every command. Help is generated from it, and a flag or an argument the
// command doesn't take is refused, naming it.
func commands() []*Command {
	tableOnce.Do(func() { table = makeTable() })
	return table
}

func cmd(c Command) *Command { return &c }

func helpOf(id string) func() string {
	if id == "" {
		return func() string { return "" } // a hidden command's: never shown
	}
	return func() string { return say(id) }
}

func makeTable() []*Command {
	return []*Command{
		cmd(Command{Name: "status", Args: "[MAC]", Max: 1, Flags: []Flag{jsonFlag}, Group: 1, Help: helpOf("cli.help.status"), Run: status}),
		cmd(Command{Name: "watch", Max: 0, Flags: []Flag{jsonFlag}, Group: 1, Help: helpOf("cli.help.watch"), Run: func(c *ctx) int {
			c.io.Stream(js.Obj{{K: "op", V: "watch"}}, func(v Reply) bool {
				if c.flags.Truthy("json") {
					c.io.Out(string(v.Raw))
				} else {
					c.io.Out(strings.Join(show(v, c.now(), "", whereOf(c.io)), "\n"))
				}
				return true
			})
			return 0
		}}),
		cmd(Command{Name: "check", Args: "[MAC]", Max: 1, Flags: []Flag{jsonFlag}, Group: 1, Help: helpOf("cli.help.check"), Run: func(c *ctx) int {
			return c.onMac(onMac{look: true,
				ask:  func(on string, _ Reply) js.Obj { return append(js.Obj{{K: "op", V: "checks"}}, onKV(on)...) },
				json: func(r Reply) []byte { return r.Raw },
				show: func(r Reply, _ string, _ Reply) {
					var failing, stuck []string
					var offered []engine.OfferRow
					r.Decode("failing", &failing)
					r.Decode("offered", &offered)
					r.Decode("stuck", &stuck)
					for _, l := range checkLines(r.String("name"), failing, offered, r.Is("fileVault"), whereOf(c.io), stuck) {
						c.io.Out(l)
					}
				}})
		}}),
		cmd(Command{Name: "log", Args: "[MAC]", Max: 1, Flags: []Flag{{Name: "since", Arg: "1h"}, {Name: "follow"}, jsonFlag}, Group: 1, Help: helpOf("cli.help.log"), Run: func(c *ctx) int {
			m := c.macOf(c.rest)
			if len(m.ws) > 0 && m.ws[0] != "" {
				return c.noMac(m.ws[0])
			}
			return logCmd(c, m.on)
		}}),
		cmd(Command{Name: "report", Args: "[MAC]", Max: 1, Flags: []Flag{jsonFlag}, Group: 1, Help: helpOf("cli.help.report"), Run: func(c *ctx) int {
			return c.onMac(onMac{
				ask: func(on string, _ Reply) js.Obj {
					return append(js.Obj{{K: "op", V: "report"}, {K: "by", V: say("cli.report.by", "version", versionText(c.io))}}, onKV(on)...)
				},
				json: func(r Reply) []byte {
					return js.Marshal(append(js.Obj{{K: "ok", V: true}}, raws(r, "path", "text")...))
				},
				show: func(r Reply, on string, _ Reply) {
					whose := say("cli.this-macs")
					if on != "" {
						whose = on + "'s"
					}
					c.io.Out(say("cli.report.saved", "whose", whose, "path", r.String("path")))
					c.io.Out(say("cli.report.note"))
				}})
		}}),
		cmd(Command{Name: "restart", Args: "[MAC]", Max: 1, Flags: []Flag{{Name: "now"}}, Group: 1, Help: helpOf("cli.help.restart"), Run: func(c *ctx) int {
			return c.onMac(onMac{
				ask: func(on string, _ Reply) js.Obj {
					req := js.Obj{{K: "op", V: "restart"}}
					if c.flags.Truthy("now") {
						req = append(req, js.KV{K: "now", V: true})
					}
					return append(req, onKV(on)...)
				},
				show: func(r Reply, on string, v Reply) {
					c.io.Out(sentence(say("cli.said", "mac", orName(on, v), "said", r.String("said"))))
				}})
		}}),
		cmd(Command{Name: "about", Args: "[MAC]", Max: 1, Flags: []Flag{jsonFlag}, Group: 1, Help: helpOf("cli.help.about"), Run: func(c *ctx) int {
			return c.onMac(onMac{
				ask: func(on string, _ Reply) js.Obj { return append(js.Obj{{K: "op", V: "about"}}, onKV(on)...) },
				json: func(r Reply) []byte {
					if raw, ok := r.M["about"]; ok {
						return raw
					}
					return []byte("undefined")
				},
				show: func(r Reply, _ string, _ Reply) {
					var lines []string
					r.Decode("lines", &lines)
					for _, l := range lines {
						c.io.Out(l)
					}
				}})
		}}),
		cmd(Command{Name: "vm list", Args: "[MAC]", Max: 1, Flags: []Flag{jsonFlag}, Group: 1, Help: helpOf("cli.help.vm-list"), Run: func(c *ctx) int {
			return c.onMac(onMac{
				ask:  func(on string, _ Reply) js.Obj { return append(js.Obj{{K: "op", V: "vms"}}, onKV(on)...) },
				json: func(r Reply) []byte { return r.Raw },
				show: func(r Reply, _ string, _ Reply) {
					var vms []vmLine
					r.Decode("vms", &vms)
					for _, l := range vmLines(r.String("name"), vms) {
						c.io.Out(l)
					}
				}})
		}}),
		cmd(Command{Name: "vm stop", Args: "VM [MAC]", Max: 2, Group: 1, Help: helpOf("cli.help.vm-stop"), Run: func(c *ctx) int {
			m := c.macOf(c.rest)
			if len(m.ws) == 0 || m.ws[0] == "" {
				return c.fail(say("cli.vm.stop-usage"))
			}
			r := c.io.Call(append(js.Obj{{K: "op", V: "vm-stop"}, {K: "vm", V: m.ws[0]}}, onKV(m.on)...))
			if !r.ok() {
				return c.fail(whyOf(r))
			}
			c.io.Out(say("cli.said", "mac", orName(m.on, m.v), "said", r.String("said")))
			return 0
		}}),
		cmd(Command{Name: "vm", Hidden: true, Max: -1, Group: 1, Help: helpOf(""), Run: func(c *ctx) int { return c.fail(say("cli.vm.usage")) }}),
		cmd(Command{Name: "exec", Args: "[MAC]", Max: 1, Flags: []Flag{{Name: "timeout", Arg: "10m"}, jsonFlag}, Takes: "yes", Group: 1, Help: helpOf("cli.help.exec"), Run: func(c *ctx) int {
			m := c.macOf(c.rest)
			if len(m.ws) > 0 && m.ws[0] != "" {
				return c.fail(say("cli.no-mac", "mac", m.ws[0]) + " " + say("cli.exec.usage"))
			}
			return execCmd(c, m.on)
		}}),
		cmd(Command{Name: "setup", Max: 0, Flags: []Flag{{Name: "offer", Arg: "LIST"}, {Name: "yes"}, {Name: "whole-mac-account", Arg: "ACCOUNT"}, {Name: "tailscale"}, {Name: "later"}}, Group: 1, Help: helpOf("cli.help.setup"), Run: setupCmd}),
		cmd(Command{Name: "offer", Args: "[LIST]", Max: 2, Flags: []Flag{{Name: "host-jobs", Arg: "N"}}, Group: 1, Help: helpOf("cli.help.offer"), Run: offerCmd}),
		cmd(Command{Name: "export", Args: "[URL|off]", Max: 1, Group: 1, Help: helpOf("cli.help.export"), Run: exportCmd}),
		cmd(Command{Name: "pause", Args: "[MAC]", Max: 1, Flags: []Flag{{Name: "now"}}, Group: 1, Help: helpOf("cli.help.pause"), Run: pauseOrResume}),
		cmd(Command{Name: "resume", Args: "[MAC]", Max: 1, Group: 1, Help: helpOf("cli.help.resume"), Run: pauseOrResume}),

		cmd(Command{Name: "run", Max: 0, Group: 2, Takes: "yes", Help: helpOf("cli.help.run"),
			Flags: []Flag{
				{Name: "kind", Arg: "linux|macos|host", Required: true},
				{Name: "on", Arg: "MAC"}, {Name: "memory", Arg: "GB"}, {Name: "out", Arg: "DIR"}, {Name: "force"}, {Name: "source", Arg: "DIR"},
				{Name: "image", Arg: "IMAGE"}, {Name: "no-secrets"}, {Name: "detach"}, {Name: "id", Arg: "ID"}, {Name: "private"},
				{Name: "whole-mac", Hidden: true}, {Name: "workspace", Hidden: true},
			},
			More: []more{{usage: "taskbox run --whole-mac --on MAC", help: helpOf("cli.help.run-whole")}}, // not copy: the command's syntax
			Run:  runJob}),
		cmd(Command{Name: "job list", Args: "[MAC]", Max: 1, Flags: []Flag{{Name: "all"}}, Group: 2, Help: helpOf("cli.help.job-list"), Run: jobList}),
		cmd(Command{Name: "job show", Args: "ID [MAC]", Max: 2, Group: 2, Help: helpOf("cli.help.job-show"), Run: jobShow}),
		cmd(Command{Name: "job logs", Args: "ID [MAC]", Max: 2, Group: 2, Help: helpOf("cli.help.job-logs"), Run: func(c *ctx) int { return jobWith(c, "logs") }}),
		cmd(Command{Name: "job wait", Args: "ID [MAC]", Max: 2, Group: 2, Help: helpOf("cli.help.job-wait"), Run: jobWait}),
		cmd(Command{Name: "job outputs", Args: "ID DIR [MAC]", Max: 3, Flags: []Flag{{Name: "force"}}, Group: 2, Help: helpOf("cli.help.job-outputs"), Run: func(c *ctx) int { return jobWith(c, "outputs") }}), // not copy: the command's syntax
		cmd(Command{Name: "job cancel", Args: "ID [MAC]", Max: 2, Group: 2, Help: helpOf("cli.help.job-cancel"), Run: func(c *ctx) int { return jobWith(c, "cancel") }}),
		cmd(Command{Name: "job end", Args: "ID [MAC]", Max: 2, Group: 2, Help: helpOf("cli.help.job-end"), Run: func(c *ctx) int { return jobWith(c, "end") }}),
		cmd(Command{Name: "job", Hidden: true, Max: -1, Group: 2, Help: helpOf(""), Run: func(c *ctx) int { return c.fail(say("cli.job.usage")) }}),

		cmd(Command{Name: "serve", Args: "DIR|REPO@REF PORT", // not copy: the command's syntax
			Max: 2, Group: 3, Help: helpOf("cli.help.serve"), Takes: "optional",
			Flags: []Flag{{Name: "for", Arg: "1h"}, {Name: "domain", Arg: "HOST"}, {Name: "on", Arg: "MAC"}, {Name: "memory", Arg: "GB", Hidden: true}, {Name: "id", Arg: "ID", Hidden: true}, {Name: "image", Arg: "IMAGE", Hidden: true}},
			Run:   serve}),
		cmd(Command{Name: "services", Args: "[MAC]", Max: 1, Group: 3, Help: helpOf("cli.help.services"), Run: services}),
		cmd(Command{Name: "close", Args: "ID", Max: 1, Group: 3, Help: helpOf("cli.help.close"), Run: closeOrExtend}),
		cmd(Command{Name: "extend", Args: "ID TIME", Max: 2, Group: 3, Help: helpOf("cli.help.extend"), Run: closeOrExtend}), // not copy: the command's syntax

		cmd(Command{Name: "pair", Args: "[MAC]", Max: 1, Group: 4, Help: helpOf("cli.help.pair"), Run: pairCmd}),
		cmd(Command{Name: "pair cancel", Args: "MAC", Max: 1, Group: 4, Help: helpOf("cli.help.pair-cancel"), Run: func(c *ctx) int {
			if len(c.rest) == 0 || c.rest[0] == "" {
				return c.fail(say("cli.pair.cancel-usage"))
			}
			return c.answer(c.send(js.Obj{{K: "type", V: "cancel-pairing"}, {K: "peer", V: c.rest[0]}}, ""), say("cli.pair.cancelled", "mac", c.rest[0]))
		}}),
		// A person approves, and only Taskbox.app can ask them: any process can run the CLI.
		cmd(Command{Name: "pair confirm", Hidden: true, Max: -1, Group: 4, Help: helpOf(""), Run: func(c *ctx) int { return c.fail(say("cli.pair.confirm-person")) }}),
		cmd(Command{Name: "unpair", Args: "MAC", Max: 1, Group: 4, Help: helpOf("cli.help.unpair"), Run: func(c *ctx) int {
			if len(c.rest) == 0 || c.rest[0] == "" {
				return c.fail(say("cli.unpair.usage"))
			}
			name := c.rest[0]
			m := c.macOf([]string{name})
			peer := m.mid
			if peer == "" {
				peer = name
			}
			r := c.send(js.Obj{{K: "type", V: "unpair"}, {K: "peer", V: peer}}, "")
			if !r.ok() {
				return c.fail(whyOf(r))
			}
			c.io.Out(say("cli.unpair.done", "mac", name, "ends", engine.UnpairEnds(name)))
			return 0
		}}),

		cmd(Command{Name: "quit", Here: true, Max: -1, Flags: []Flag{{Name: "yes"}, {Name: "force", Hidden: true}}, Group: 5, Help: helpOf("cli.help.quit"), Run: func(c *ctx) int {
			return quit(c.io, c.flags.True("yes") || c.flags.True("force"))
		}}),
		cmd(Command{Name: "start", Here: true, Max: -1, Group: 5, Help: helpOf("cli.help.start"), Run: func(c *ctx) int {
			if c.io.Call(js.Obj{{K: "op", V: "view"}}).ok() {
				c.io.Out(say("cli.start.already"))
				return 0
			}
			if c.io.Start == nil {
				return c.fail(say("cli.start.cant"))
			}
			c.io.Out(say("cli.start.opening"))
			if why := c.io.Start(); why != "" {
				return c.fail(why)
			}
			c.io.Out(say("cli.start.running"))
			return 0
		}}),
		cmd(Command{Name: "update", Args: "[MAC]", Max: 1, Group: 5, Help: helpOf("cli.help.update"), Run: func(c *ctx) int {
			return c.onMac(onMac{
				ask: func(on string, _ Reply) js.Obj { return append(js.Obj{{K: "op", V: "update"}}, onKV(on)...) },
				show: func(_ Reply, on string, _ Reply) {
					onText, prefix := "", ""
					if on != "" {
						onText, prefix = " "+on, on+": "
					}
					c.io.Out(prefix + say("cli.update.started", "on", onText))
				}})
		}}),
		cmd(Command{Name: "connect", Args: "github", Max: 2, Group: 5, Help: helpOf("cli.help.connect"), Run: connect}),
		cmd(Command{Name: "tls reset", Here: true, Max: 0, Group: 5, Help: helpOf("cli.help.tls-reset"), Run: func(c *ctx) int {
			r := c.io.Call(js.Obj{{K: "op", V: "new-tls-key"}})
			if !r.ok() {
				return c.fail(whyOf(r))
			}
			c.io.Out(r.String("said"))
			return 0
		}}),
		cmd(Command{Name: "tls", Hidden: true, Max: -1, Group: 5, Help: helpOf(""), Run: func(c *ctx) int { return c.fail(say("cli.tls.usage")) }}),
		cmd(Command{Name: "remove", Hidden: true, Max: -1, Group: 5, Help: helpOf(""), Run: func(c *ctx) int { return c.fail(say("cli.remove.menu")) }}),
		cmd(Command{Name: "version", Max: 0, Group: 5, Help: helpOf("cli.help.version"), Run: func(c *ctx) int {
			c.io.Out(versionText(c.io))
			return 0
		}}),
		cmd(Command{Name: "help", Args: "[COMMAND]", Max: 2, Group: 5, Help: helpOf("cli.help.help"), Run: func(c *ctx) int {
			if one := find(c.rest); one != nil && !one.Hidden {
				c.io.Out(strings.Join(helpRows(UsageOf(one), one.Help()), "\n"))
				return 0
			}
			c.io.Out(Usage())
			return 0
		}}),
	}
}

// orName is on, or this Mac's name from the view.
func orName(on string, v Reply) string {
	if on != "" {
		return on
	}
	return v.String("name")
}

// raws is each key of r that is there, as it came: JSON.stringify leaves out what is undefined.
func raws(r Reply, keys ...string) []js.KV {
	var out []js.KV
	for _, k := range keys {
		if raw, ok := r.M[k]; ok {
			out = append(out, js.KV{K: k, V: json.RawMessage(raw)})
		}
	}
	return out
}

func status(c *ctx) int {
	c.look()
	first := c.io.Call(js.Obj{{K: "op", V: "view"}})
	// Stopped is a state, not a failure: status says it, and how to start it.
	if !first.ok() && first.Is("stopped") {
		if c.flags.Truthy("json") {
			c.io.Out(string(js.Marshal(js.Obj{{K: "ok", V: true}, {K: "stopped", V: true}, {K: "why", V: whyOf(first)}})))
		} else {
			c.io.Out(say("cli.status.stopped", "why", whyOf(first)))
		}
		return 0
	}
	v := c.view()
	if c.flags.Truthy("json") {
		c.io.Out(string(v.Raw))
		return 0
	}
	only := ""
	if len(c.rest) > 0 {
		only = c.rest[0]
	}
	for _, l := range show(v, c.now(), only, whereOf(c.io)) {
		c.io.Out(l)
	}
	return 0
}

// onMac is a command on this Mac or the Mac it names, which prints what the background process answers: the
// shared shape of check, about, report, restart, update and vm list.
type onMac struct {
	ask  func(on string, v Reply) js.Obj
	show func(r Reply, on string, v Reply)
	look bool
	json func(r Reply) []byte
}

func (c *ctx) onMac(o onMac) int {
	m := c.macOf(c.rest)
	if len(m.ws) > 0 && m.ws[0] != "" {
		return c.noMac(m.ws[0])
	}
	if o.look && m.on == "" {
		c.look()
	}
	r := c.io.Call(o.ask(m.on, m.v))
	if !r.ok() {
		return c.fail(whyOf(r))
	}
	if c.flags.Truthy("json") && o.json != nil {
		c.io.Out(string(o.json(r)))
		return 0
	}
	o.show(r, m.on, m.v)
	return 0
}

func pauseOrResume(c *ctx) int {
	m := c.macOf(c.rest)
	if c.cmd.Name == "pause" {
		t := "pause"
		if c.flags.Truthy("now") {
			t = "pause-now"
		}
		return c.answer(c.send(js.Obj{{K: "type", V: t}}, m.on), say("cli.paused", "mac", orName(m.on, m.v)))
	}
	var generation json.RawMessage
	if m.mid != "" {
		var gens map[string]json.RawMessage
		m.v.Decode("generations", &gens)
		generation = gens[m.mid]
	} else {
		generation = m.v.M["generation"]
	}
	if len(generation) == 0 {
		var who any // on!, which is undefined for this Mac
		if m.on != "" {
			who = m.on
		}
		return c.fail(say("cli.not-read", "mac", who))
	}
	return c.answer(c.send(js.Obj{{K: "type", V: "resume"}, {K: "generation", V: generation}}, m.on), say("cli.resumed", "mac", orName(m.on, m.v)))
}

// services is every service this Mac knows of: its own, and each paired Mac's at its last read.
type serviceOf struct {
	mac string
	s   engine.StatusService
}

func servicesOf(v Reply) []serviceOf {
	var out []serviceOf
	var own []engine.StatusService
	v.Decode("services", &own)
	for _, s := range own {
		out = append(out, serviceOf{v.String("name"), s})
	}
	// Object.entries order: the keys as the JSON gave them.
	var names map[string]string
	v.Decode("names", &names)
	for _, kv := range orderedKeys(v.M["peerServices"]) {
		var list []engine.StatusService
		json.Unmarshal(kv.raw, &list)
		name, ok := names[kv.key]
		if !ok {
			name = kv.key
		}
		for _, s := range list {
			out = append(out, serviceOf{name, s})
		}
	}
	return out
}

type rawKV struct {
	key string
	raw json.RawMessage
}

// orderedKeys is a JSON object's keys in order, as Object.entries gives them (whole-number keys first).
func orderedKeys(raw json.RawMessage) []rawKV {
	if len(raw) == 0 {
		return nil
	}
	d := json.NewDecoder(strings.NewReader(string(raw)))
	if t, err := d.Token(); err != nil || t != json.Delim('{') {
		return nil
	}
	var idx, rest []rawKV
	for d.More() {
		t, err := d.Token()
		if err != nil {
			return nil
		}
		k, _ := t.(string)
		var v json.RawMessage
		if d.Decode(&v) != nil {
			return nil
		}
		if isIndex(k) {
			idx = append(idx, rawKV{k, v})
		} else {
			rest = append(rest, rawKV{k, v})
		}
	}
	sortIndex(idx)
	return append(idx, rest...)
}

func services(c *ctx) int {
	v := c.view()
	var list []serviceOf
	for _, x := range servicesOf(v) {
		if len(c.rest) == 0 || c.rest[0] == "" || x.mac == c.rest[0] {
			list = append(list, x)
		}
	}
	if len(list) == 0 {
		c.io.Out(say("cli.services.none"))
		return 0
	}
	for _, x := range list {
		s := x.s
		open := s.State == "starting" || s.State == "live"
		closes := ""
		switch {
		case open:
			closes = "  " + say("cli.services.closes", "time", hhmm(float64(s.Until)))
			if s.State == "starting" && s.Reason != "" {
				closes += "  " + s.Reason
			}
		case s.Reason != "":
			closes = "  " + s.Reason
		}
		c.io.Out(js.PadEnd(x.mac, 14) + " " + js.PadEnd(s.ID, 16) + " " + js.PadEnd(s.State, 9) + " " + s.URL + closes)
	}
	return 0
}

func closeOrExtend(c *ctx) int {
	name := c.cmd.Name
	id, t := "", ""
	if len(c.rest) > 0 {
		id = c.rest[0]
	}
	if len(c.rest) > 1 {
		t = c.rest[1]
	}
	if id == "" || (name == "extend" && t == "") {
		if name == "close" {
			return c.fail(say("cli.close.usage"))
		}
		return c.fail(say("cli.extend.usage"))
	}
	forMs := 0.0
	if name == "extend" {
		var ok bool
		if forMs, ok = durationOf(t); !ok {
			return c.fail(say("cli.extend.bad-time", "time", t))
		}
	}
	v := c.view()
	var held *serviceOf
	for _, x := range servicesOf(v) {
		if x.s.ID == id && (x.s.State == "starting" || x.s.State == "live") {
			held = &x
			break
		}
	}
	if held == nil {
		return c.fail(say("cli.service.none-open", "id", id))
	}
	on := held.mac
	if on == v.String("name") {
		on = ""
	}
	if name == "close" {
		return c.answer(c.send(js.Obj{{K: "type", V: "close"}, {K: "id", V: id}}, on), say("cli.close.closing", "id", id, "mac", held.mac))
	}
	later := say("cli.secs", "n", forMs/1000)
	if forMs >= 60_000 {
		later = say("cli.mins", "n", js.Round(forMs/60_000))
	}
	return c.answer(c.send(js.Obj{{K: "type", V: "extend"}, {K: "id", V: id}, {K: "forMs", V: forMs}}, on), say("cli.extend.done", "id", id, "mac", held.mac, "later", later))
}

// quitGoneMs: how long taskbox quit waits for the background process to go.
const quitGoneMs = 60_000

// quit, as the menu's Quit: with work running it says what ends and asks (--yes: don't ask), then waits until
// the background process has gone, so taskbox start can follow it.
func quit(io Io, yes bool) int {
	req := js.Obj{{K: "op", V: "quit"}}
	if yes {
		req = append(req, js.KV{K: "force", V: true})
	}
	r := io.Call(req)
	if !r.ok() && r.Is("stopped") {
		io.Out(say("cli.quit.not-running"))
		return 0
	}
	if !r.ok() && r.Is("confirm") {
		io.Out(whyOf(r))
		var ends []string
		r.Decode("ends", &ends)
		for _, e := range ends {
			io.Out(indent(say("cli.quit.end-item", "what", e)))
		}
		if !io.TTY {
			io.Out(say("cli.quit.nothing-stopped"))
			return 1
		}
		a := strings.ToLower(js.Trim(io.Prompt(say("cli.quit.prompt") + " ")))
		if a != "yes" && a != "y" {
			io.Out(say("cli.quit.still-running"))
			return 1
		}
		r = io.Call(js.Obj{{K: "op", V: "quit"}, {K: "force", V: true}})
	}
	if !r.ok() {
		io.Out(whyOf(r))
		return 1
	}
	var ends []string
	r.Decode("ends", &ends)
	if len(ends) > 0 {
		io.Out(say("cli.quit.ending"))
	}
	for waited := 0; waited < quitGoneMs; waited += 500 {
		v := io.Call(js.Obj{{K: "op", V: "view"}})
		if !v.ok() && v.Is("stopped") {
			io.Out(say("cli.quit.gone"))
			return 0
		}
		io.Sleep(500)
	}
	io.Out(say("cli.quit.stuck", "secs", quitGoneMs/1000))
	return 1
}

// connecting is GitHub's connection as the agent has it: the engine's rows GH1-GH6 move it, the CLI only shows it.
type connecting struct {
	State  string `json:"state"`
	Detail string `json:"detail"`
	Org    string `json:"org"`
}

func connect(c *ctx) int {
	if len(c.rest) == 0 || c.rest[0] != "github" {
		return c.fail(say("cli.connect.only-github"))
	}
	if !c.io.TTY {
		return c.fail(say("cli.connect.needs-person"))
	}
	v := c.view()
	var org string
	if len(c.rest) > 1 {
		org = c.rest[1]
	} else {
		var g struct {
			Org *string `json:"org"`
		}
		if v.Decode("github", &g) && g.Org != nil {
			org = *g.Org
		} else {
			org = js.Trim(c.io.Prompt(say("cli.connect.prompt") + " "))
		}
	}
	if org == "" {
		return c.fail(say("cli.connect.no-org"))
	}
	r := c.send(js.Obj{{K: "type", V: "connect-github"}, {K: "org", V: org}}, "")
	if !r.ok() {
		return c.fail(whyOf(r))
	}
	return followConnect(c)
}

// followConnect follows the connect it started, each change as it comes: the browser's part, then GitHub read
// until it says the App is installed as it should be, for up to 10 minutes after the App is made.
func followConnect(c *ctx) int {
	code := -1
	said := ""
	var until int64
	stopWith := func(n int, l string) bool { code = n; c.io.Out(l); return false }
	c.io.Stream(js.Obj{{K: "op", V: "watch"}}, func(v Reply) bool {
		if raw, ok := v.M["ok"]; ok && string(raw) == "false" {
			return stopWith(1, whyOf(v))
		}
		var g connecting
		if !v.Decode("github", &g) {
			return true
		}
		if g.State == "done" {
			return stopWith(0, say("cli.connect.connected", "detail", g.Detail))
		}
		if g.Detail != "" && g.Detail != said {
			c.io.Out(say("cli.connect.said", "detail", g.Detail))
			said = g.Detail
		}
		if g.State == "failed" {
			code = 1
			return false
		}
		for _, s := range engine.CONNECTING {
			if s == g.State {
				return true
			}
		}
		if until == 0 {
			until = c.now() + engine.CONNECT_WAIT_MS
		}
		if c.now() >= until {
			return stopWith(1, say("cli.connect.not-yet", "detail", g.Detail))
		}
		return true
	})
	if code < 0 {
		c.io.Out(say("cli.connect.lost"))
		return 1
	}
	return code
}
