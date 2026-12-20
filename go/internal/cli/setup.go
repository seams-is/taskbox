package cli

import (
	"encoding/json"
	"os"
	"regexp"
	"strconv"
	"strings"

	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// stepTitle is a setup step, by name, as the app shows it.
func stepTitle(step string) string {
	switch step {
	case "installer", "offers", "account", "whole-mac", "checks", "tailscale", "agent", "pair":
		return say("setup.step-" + step)
	}
	return step
}

// both is the person's one yes for what this Mac offers and its whole-Mac account together (person.ts BOTH).
const both = "set-offers-whole-mac"

type setupAsk struct {
	Account  string `json:"account"`
	Offers   bool   `json:"offers"`
	WholeMac *struct {
		Accounts []string `json:"accounts"`
	} `json:"wholeMac"`
	Tailscale bool `json:"tailscale"`
}

// setupCmd sets this Mac up, answering what it asks: the background process says what it needs, and goes on once
// it has it.
func setupCmd(c *ctx) int {
	io, f := c.io, c.flags
	var offers *engine.Offers
	if s, ok := f.Str("offer"); ok {
		o, why := offersOf(s)
		if why != "" {
			return c.fail(why)
		}
		offers = &o
	}
	account := f.True("yes")
	if f.True("later") && f.True("tailscale") {
		return c.fail(say("cli.setup.tailscale-both"))
	}
	tailscale := ""
	if f.True("later") {
		tailscale = "later"
	} else if f.True("tailscale") {
		tailscale = "install"
	}
	// The whole-Mac account, by name; "add" opens System Settings to add one.
	whole, _ := f.Str("whole-mac-account")
	for {
		req := js.Obj{{K: "op", V: "setup"}}
		if offers != nil {
			req = append(req, js.KV{K: "offers", V: offersJSON(*offers)})
		}
		if account {
			req = append(req, js.KV{K: "account", V: true})
		}
		switch {
		case whole == "add":
			req = append(req, js.KV{K: "addUser", V: true})
		case whole != "":
			req = append(req, js.KV{K: "wholeMac", V: whole})
		}
		if tailscale != "" {
			req = append(req, js.KV{K: "tailscale", V: tailscale})
		}
		r := io.Call(req)
		if tailscale == "install" {
			tailscale = ""
		}
		if whole == "add" {
			whole = ""
		}
		needsPerson := !r.ok() && r.String("code") == "needs-person"
		person, _ := r.Str("person")
		// What it offers and the whole-Mac account, picked together: one yes in Taskbox names both.
		if needsPerson && person == both && offers != nil && whole != "" {
			yes := withPerson(c, r, js.Obj{{K: "type", V: "set-offers"}, {K: "offers", V: offersJSON(*offers)}}, say("cli.this-mac"), js.KV{K: "wholeMac", V: whole})
			if !yes.ok() {
				return c.fail(whyOf(yes))
			}
			whole = "" // chosen with the offers: the next pass goes on from there
			continue
		}
		// The whole-Mac account is the person's to choose: they say yes in Taskbox, then setup goes on.
		if needsPerson && person == "set-whole-mac" && whole != "" {
			yes := withPerson(c, r, js.Obj{{K: "type", V: "set-whole-mac"}, {K: "account", V: js.Obj{{K: "name", V: whole}}}}, say("cli.this-mac"))
			if !yes.ok() {
				return c.fail(whyOf(yes))
			}
			whole = ""
			continue
		}
		// What it offers lowers safety from nothing offered: the person says yes in Taskbox, then setup goes on.
		if needsPerson && offers != nil {
			yes := withPerson(c, r, js.Obj{{K: "type", V: "set-offers"}, {K: "offers", V: offersJSON(*offers)}}, say("cli.this-mac"))
			if !yes.ok() {
				return c.fail(whyOf(yes))
			}
			continue
		}
		if !r.ok() {
			return c.fail(whyOf(r))
		}
		var steps []stepRow
		r.Decode("steps", &steps)
		for _, s := range steps {
			l := js.PadEnd(s.State, 14) + " " + stepTitle(s.Step)
			if s.Detail != "" {
				l += ": " + s.Detail
			}
			io.Out(indent(l))
		}
		if r.Truthy("installed") {
			io.Out(say("cli.setup.done"))
			var offered []engine.OfferRow
			r.Decode("offered", &offered)
			for _, o := range offered {
				io.Out(offeredLine(engine.OfferedRow{OfferRow: o, Name: engine.OFFER_NAMES[o.Type], Word: engine.OFFER_WORDS[o.State]}, whereOf(io)))
			}
			return 0
		}
		var ask setupAsk
		if !r.Decode("ask", &ask) {
			io.Out(say("cli.setup.waiting"))
			return 0
		}
		if ask.Tailscale {
			if !io.TTY {
				io.Out(say("cli.setup.tailscale-waiting"))
				return 0
			}
			t := strings.ToLower(js.Trim(io.Prompt(say("cli.setup.tailscale-prompt") + " ")))
			// Another word isn't Return: it is named, and asked again.
			for t != "" && t != "later" && t != "tailscale" {
				t = strings.ToLower(js.Trim(io.Prompt(say("cli.setup.tailscale-unknown", "word", t) + " ")))
			}
			switch t {
			case "later":
				tailscale = "later"
			case "tailscale":
				tailscale = "install"
			default:
				tailscale = ""
			}
			continue
		}
		names := ""
		if ask.WholeMac != nil {
			names = strings.Join(ask.WholeMac.Accounts, ", ")
			if names == "" {
				names = say("cli.setup.whole-mac-none")
			}
		}
		if !io.TTY && ask.WholeMac != nil && !ask.Offers && ask.Account == "" {
			return c.fail(say("cli.setup.needs-whole-mac", "list", names))
		}
		if !io.TTY {
			yes := ""
			if ask.Account != "" || ask.Offers {
				yes = " --yes"
			}
			return c.fail(say("cli.setup.needs-answers", "yes", yes))
		}
		if ask.Offers && offers == nil {
			typed := js.Trim(io.Prompt(say("cli.setup.offers-prompt") + " "))
			if typed == "" {
				typed = "none"
			}
			o, why := offersOf(typed)
			if why != "" {
				return c.fail(why)
			}
			offers = &o
		}
		if ask.Account != "" && !account {
			yes := strings.ToLower(js.Trim(io.Prompt(say("cli.setup.account-prompt", "account", ask.Account) + " ")))
			if yes != "yes" && yes != "y" {
				return c.fail(say("cli.setup.account-no"))
			}
			account = true
		}
		// Asked with the offers, the account is only for host jobs: picked now, so one yes covers both.
		if ask.WholeMac != nil && (!ask.Offers || (offers != nil && offers.Host)) && whole == "" {
			typed := js.Trim(io.Prompt(say("cli.setup.whole-mac-prompt", "list", names) + " "))
			if typed == "" {
				return c.fail(say("cli.setup.needs-whole-mac", "list", names))
			}
			whole = typed
		}
	}
}

// withPerson: a change only this Mac's person may make (it lowers a safety setting). Taskbox asks them for Touch
// ID or the Mac's password, and the CLI waits for their answer. Any process can run the CLI, so it never stands
// for them.
func withPerson(c *ctx, r Reply, event js.Obj, mac string, also ...js.KV) Reply {
	if r.ok() || r.String("code") != "needs-person" {
		return r
	}
	c.io.Out(say("person.asking", "mac", mac))
	return c.io.Call(append(js.Obj{{K: "op", V: "ask-person"}, {K: "event", V: event}}, also...))
}

var digits = regexp.MustCompile(`^\d+$`)

func offerCmd(c *ctx) int {
	m := c.macOf(c.rest)
	name := m.v.String("name")
	if m.on != "" && m.on != name {
		return c.fail(say("cli.offer.other-mac", "mac", m.on))
	}
	var now engine.Offers
	nowRaw, haveNow := m.v.M["offers"]
	if haveNow && string(nowRaw) != "null" {
		json.Unmarshal(nowRaw, &now)
	} else {
		haveNow = false
	}
	capsRaw, haveCaps := m.v.M["caps"]
	if haveCaps && string(capsRaw) == "null" {
		haveCaps = false
	}
	var caps map[string]float64
	if haveCaps {
		json.Unmarshal(capsRaw, &caps)
	}
	hostJobs := c.flags.get("host-jobs")
	first := ""
	if len(m.ws) > 0 {
		first = m.ws[0]
	}
	if first == "" && !hostJobs.seen {
		// No list: what this Mac offers now, as a list the command takes, and how to change it.
		var words []string
		for _, k := range offerKeys {
			if offerOn(now, k.key) {
				words = append(words, k.word)
			}
		}
		list := strings.Join(words, ",")
		if list == "" {
			list = "none"
		}
		c.io.Out(say("cli.offer.now", "mac", name, "list", list))
		if haveCaps {
			c.io.Out(say("cli.host-jobs-now", "n", capsValue(capsRaw, "host")))
		}
		c.io.Out(say("cli.offer.how"))
		return 0
	}
	var offers any
	if first != "" {
		o, why := offersOf(first)
		if why != "" {
			return c.fail(why)
		}
		offers = offersJSON(o)
	} else if haveNow {
		offers = nowRaw
	} else {
		offers = offersJSON(engine.Offers{})
	}
	n, hasN := 0.0, false
	if !hostJobs.set && hostJobs.seen && digits.MatchString(hostJobs.str) {
		n, hasN = js.Number(hostJobs.str), true
	}
	if hostJobs.seen && (!hasN || n < 1) {
		return c.fail(say("cli.host-jobs-number"))
	}
	if hasN && !haveCaps {
		return c.fail(say("cli.host-jobs-old", "mac", name))
	}
	event := js.Obj{{K: "type", V: "set-offers"}, {K: "offers", V: offers}}
	if hasN {
		event = append(event, js.KV{K: "caps", V: withKey(capsRaw, "host", n)})
	}
	r := withPerson(c, c.send(event, m.on), event, name)
	var said []string
	if first != "" {
		where := m.on
		if where == "" {
			where = say("cli.this-mac")
		}
		said = append(said, say("cli.offer.set", "mac", where, "list", first))
	}
	if hasN {
		said = append(said, say("cli.host-jobs-now", "n", n))
	}
	return c.answer(r, strings.Join(said, "\n"))
}

// capsValue is caps[k] as it was sent, for words.
func capsValue(raw json.RawMessage, k string) any {
	for _, kv := range orderedKeys(raw) {
		if kv.key == k {
			return js.String(kv.raw)
		}
	}
	return nil
}

// withKey is {...obj, k: v}: the object's keys in order, k's value replaced where it is, or put last.
func withKey(raw json.RawMessage, k string, v any) js.Obj {
	var out js.Obj
	found := false
	for _, kv := range orderedKeys(raw) {
		if kv.key == k {
			out = append(out, js.KV{K: k, V: v})
			found = true
		} else {
			out = append(out, js.KV{K: kv.key, V: kv.raw})
		}
	}
	if !found {
		out = append(out, js.KV{K: k, V: v})
	}
	return out
}

// exportCmd: OTLP export, where this Mac sends its health and log, or off. Data leaves the Mac, so turning it on
// or to another collector asks the person in Taskbox; turning it off asks no one.
func exportCmd(c *ctx) int {
	url := ""
	if len(c.rest) > 0 {
		url = c.rest[0]
	}
	if url == "" {
		r := c.io.Call(js.Obj{{K: "op", V: "about"}})
		if !r.ok() {
			return c.fail(whyOf(r))
		}
		var about struct {
			Telemetry *struct {
				Export *exportStatus `json:"export"`
			} `json:"telemetry"`
		}
		r.Decode("about", &about)
		if about.Telemetry != nil && about.Telemetry.Export != nil {
			c.io.Out(exportText(*about.Telemetry.Export))
		} else {
			c.io.Out(say("cli.export.off"))
		}
		c.io.Out(say("cli.export.how"))
		return 0
	}
	endpoint := url
	if url == "off" {
		endpoint = ""
	}
	if endpoint != "" {
		if bad := engine.ExportProblem(endpoint); bad != "" {
			return c.fail(bad)
		}
	}
	event := js.Obj{{K: "type", V: "set-export"}}
	if endpoint != "" {
		event = append(event, js.KV{K: "endpoint", V: endpoint})
	}
	r := withPerson(c, c.send(event, ""), event, say("cli.this-mac"))
	if endpoint != "" {
		return c.answer(r, say("cli.export.set", "url", endpoint))
	}
	return c.answer(r, say("cli.export.stopped"))
}

// serve: the service starts at once or says why not, then this waits for its URL to answer from outside and
// prints it, with how long it took.
func serve(c *ctx) int {
	io, f := c.io, c.flags
	from, portText := "", ""
	if len(c.rest) > 0 {
		from = c.rest[0]
	}
	if len(c.rest) > 1 {
		portText = c.rest[1]
	}
	if from == "" || portText == "" {
		return c.fail(say("cli.serve.usage"))
	}
	port := js.Number(portText)
	if !js.IsInteger(port) || port < 1 || port > 65535 {
		return c.fail(say("cli.serve.bad-port", "port", portText))
	}
	forMs := float64(engine.SERVICE_DEFAULT_MS)
	if s, ok := f.Str("for"); ok {
		var good bool
		if forMs, good = durationOf(s); !good {
			return c.fail(say("cli.serve.bad-for", "time", f.text("for")))
		}
	}
	on, onSet := f.Str("on")
	dir, isDir := "", false
	if io.Folder != nil {
		dir, isDir = io.Folder(from)
	}
	repo, ref, isRepo := "", "", false
	if !isDir {
		repo, ref, isRepo = repoOf(from)
	}
	if !isDir && !isRepo {
		return c.fail(say("cli.serve.bad-from", "from", from))
	}
	if isDir {
		home, _ := os.UserHomeDir()
		if wide := serveFolderProblem(dir, home); wide != "" {
			return c.fail(wide)
		}
		if on != "" {
			return c.fail(say("cli.serve.folder-here", "port", port, "on", on))
		}
	}
	domain := ""
	if s, ok := f.Str("domain"); ok {
		domain = strings.ToLower(s)
	}
	exit := "cloudflare-quick"
	token := ""
	if domain != "" {
		exit = "cloudflare-named"
		if io.Env != nil {
			token, _ = io.Env("TUNNEL_TOKEN")
		}
		if token == "" {
			return c.fail(say("cli.serve.no-token", "domain", domain, "port", port))
		}
	}
	memoryGB := 2.0
	if f.Has("memory") {
		memoryGB = js.Number(f.text("memory"))
	}
	if !(memoryGB > 0) {
		return c.fail(say("cli.serve.memory"))
	}
	id := "svc-" + randomHex(3)
	if s, ok := f.Str("id"); ok {
		id = s
	}
	service := js.Obj{{K: "id", V: id}, {K: "port", V: port}, {K: "memoryGB", V: memoryGB}, {K: "forMs", V: forMs}, {K: "exit", V: exit}}
	if domain != "" {
		service = append(service, js.KV{K: "domain", V: domain}, js.KV{K: "token", V: true})
	}
	image := defaultImages["linux"]
	if s, ok := f.Str("image"); ok {
		image = s
	}
	payload := js.Obj{{K: "image", V: image}}
	if isDir {
		payload = append(payload, js.KV{K: "source", V: js.Obj{{K: "dir", V: dir}}})
	} else {
		payload = append(payload, js.KV{K: "source", V: js.Obj{{K: "repo", V: repo}, {K: "ref", V: ref}}})
	}
	if len(c.command) > 0 {
		payload = append(payload, js.KV{K: "command", V: c.command})
	}
	t0 := c.now()
	req := js.Obj{{K: "op", V: "command"}, {K: "event", V: js.Obj{{K: "type", V: "serve"}, {K: "service", V: service}}}, {K: "payload", V: payload}}
	req = append(req, onKV(on)...)
	if token != "" {
		req = append(req, js.KV{K: "token", V: token})
	}
	r := io.Call(req)
	if !r.ok() {
		return c.fail(whyOf(r))
	}
	whereText := on
	if !onSet {
		whereText = say("cli.this-mac")
	}
	io.Out(say("cli.serve.starting", "id", id, "where", whereText))
	if domain != "" {
		io.Out(indent(say("cli.serve.token-note", "domain", domain)))
	}
	// While its image downloads it says how far, and the wait counts from the last word it gave.
	said := ""
	heard := t0
	for {
		if on != "" {
			io.Sleep(2_000)
		} else {
			io.Sleep(1_000)
		}
		var v Reply
		if on != "" {
			v = io.Call(js.Obj{{K: "op", V: "read"}, {K: "peer", V: on}})
		} else {
			v = io.Call(js.Obj{{K: "op", V: "view"}})
		}
		mac := on
		if !onSet {
			mac = v.String("name")
		}
		var s *engine.StatusService
		for _, x := range servicesOf(v) {
			if x.s.ID == id && x.mac == mac {
				s = &x.s
				break
			}
		}
		if s != nil && s.State == "starting" && s.Reason != "" && s.Reason != said {
			said = s.Reason
			heard = c.now()
			io.Out(indent(said))
		}
		if s != nil && s.State == "live" {
			io.Out(s.URL)
			io.Out(indent(say("cli.serve.live", "secs", js.ToFixed(float64(c.now()-t0)/1000, 1), "where", whereText, "time", hhmm(float64(s.Until)), "id", id)))
			return 0
		}
		if s != nil && s.State != "starting" {
			why := s.Reason
			if why == "" {
				why = s.State
			}
			return c.fail(say("cli.serve.not-live", "id", id, "why", why))
		}
		if c.now()-heard > 6*60_000 {
			return c.fail(say("cli.serve.silent", "id", id))
		}
	}
}

// pairCmd: the tailnet's Macs from Tailscale, then the one named or picked. Without Tailscale's list a typed
// name is still tried as it is, and so is a typed address that isn't in it (the direct path).
func pairCmd(c *ctx) int {
	typed := ""
	if len(c.rest) > 0 {
		typed = c.rest[0]
	}
	if typed == "" {
		var pairing []pairRow
		c.view().Decode("pairing", &pairing)
		for _, p := range pairing {
			c.io.Out(pairingLine(p.who(), p.Code, p.Grants))
		}
	}
	// This taskbox pair is one opener of Add a Mac's search: its ending stops nobody else's.
	defer c.io.Call(js.Obj{{K: "op", V: "macs-closed"}, {K: "opener", V: opener(c.io)}})
	return pairPicked(c.io, typed, false)
}

func opener(io Io) string { return "cli-" + strconv.Itoa(io.Pid) }

// bonjourSettleMs: nobody nearby yet; Bonjour starts with the first read, so it is read once more, a moment later.
const bonjourSettleMs = 3_000

type macList struct {
	Macs  []macRow `json:"macs"`
	Local bool     `json:"local"`
	Here  string   `json:"here"`
	Lan   *string  `json:"lan"`
}

func pairPicked(io Io, typed string, told bool) int {
	fail := func(why string) int { io.Out(why); return 1 }
	req := js.Obj{{K: "op", V: "macs"}, {K: "opener", V: opener(io)}}
	r := io.Call(req)
	if typed == "" && r.Is("ok") && r.Is("local") && isEmptyArray(r.M["macs"]) {
		io.Sleep(bonjourSettleMs)
		r = io.Call(req)
	}
	var list macList
	r.Decode("macs", &list.Macs)
	list.Local = r.Is("local")
	list.Here, _ = r.Str("here")
	// Why macOS will ask for Local Network access, once, before a dial on the direct path can bring it up.
	lan := ""
	if s, ok := r.Str("lan"); ok && !told {
		lan = s
		list.Lan = &s
	}
	var macs []macRow
	if r.ok() && len(r.M["macs"]) > 0 && r.M["macs"][0] == '[' {
		macs = list.Macs
	}
	width := 12
	for _, m := range macs {
		width = max(width, js.Len(m.Name))
	}
	width += 2
	// Found nearby (Bonjour): said so, each with its address, and the empty list says to open Add a Mac there.
	local := r.ok() && list.Local
	empty := say("app.add.empty")
	if local {
		empty = say("app.add.empty-nearby")
	}
	listing := func() []string {
		if len(macs) == 0 {
			return []string{"  " + empty}
		}
		out := make([]string, len(macs))
		for i, m := range macs {
			l := "  " + js.PadStart(strconv.Itoa(i+1), 2) + "  " + rowLine(m, io.Now(), width, local)
			if m.Why != "" && !m.Paired {
				l += "  (" + m.Why + ")"
			}
			out[i] = l
		}
		return out
	}
	available := func() []string {
		var out []string
		for _, m := range macs {
			if m.Why == "" {
				out = append(out, m.Name)
			}
		}
		return out
	}
	if typed != "" {
		if !r.ok() {
			return pairWhenReady(io, typed, typed, lan)
		}
		p, why := pick(macs, typed)
		if p == nil && why == "" && (len(macs) == 0 || isAddress(typed)) {
			t := js.Trim(typed)
			return pairWhenReady(io, t, t, lan)
		}
		if p == nil && why == "" {
			then := empty
			if a := available(); len(a) > 0 {
				then = say("cli.pair.available", "list", strings.Join(a, ", "))
			}
			if local {
				return fail(say("cli.pair.no-mac-nearby", "mac", typed, "then", then))
			}
			return fail(say("cli.pair.no-mac", "mac", typed, "then", then))
		}
		if why != "" {
			return fail(say("cli.pair.why", "why", why))
		}
		return pairWhenReady(io, p.address(), p.Name, lan)
	}
	if !r.ok() {
		return fail(say("cli.pair.list-failed", "why", whyOf(r)))
	}
	if local {
		io.Out(say("cli.pair.listing-nearby"))
	} else {
		io.Out(say("cli.pair.listing"))
	}
	for _, l := range listing() {
		io.Out(l)
	}
	if list.Here != "" {
		io.Out(indent(say("app.add.here", "address", list.Here)))
	}
	if lan != "" && list.Local {
		io.Out(indent(lan))
	}
	if len(available()) == 0 {
		if len(macs) > 0 {
			return fail(say("cli.pair.none-now"))
		}
		return 1
	}
	if !io.TTY {
		return fail(say("cli.pair.name-one"))
	}
	a := js.Trim(io.Prompt(say("cli.pair.which") + " "))
	if a == "" {
		return 0
	}
	n := js.Number(a)
	next := a
	if js.IsInteger(n) && n >= 1 && n <= float64(len(macs)) {
		next = macs[int(n)-1].Name
	}
	return pairPicked(io, next, told || (list.Lan != nil && list.Local))
}

func isEmptyArray(raw json.RawMessage) bool {
	var a []json.RawMessage
	return len(raw) > 0 && raw[0] == '[' && json.Unmarshal(raw, &a) == nil && len(a) == 0
}

var (
	portSuffix = regexp.MustCompile(`:\d+$`)
	dotLocal   = regexp.MustCompile(`(?i)\.local\.?$`)
)

type hello struct {
	Name    *string `json:"name"`
	Install string  `json:"install"`
	Setup   *struct {
		N       *float64 `json:"n"`
		Of      *float64 `json:"of"`
		Waiting string   `json:"waiting"`
	} `json:"setup"`
}

// pairWhenReady waits for the Mac at host to answer and finish its setup, showing where it is, then pairs.
func pairWhenReady(io Io, host, name, lan string) int {
	last := ""
	// On the direct path: an address on it, or a name on this network (.local); never a tailnet one.
	h0 := portSuffix.ReplaceAllString(host, "")
	if lan != "" && (isDirectAddress(h0) || dotLocal.MatchString(h0)) {
		io.Out(indent(lan))
	}
	for {
		r := io.Call(js.Obj{{K: "op", V: "hello"}, {K: "address", V: host}})
		var h hello
		got := r.Decode("hello", &h)
		if got && h.Install == "installed" {
			return pair(io, host)
		}
		var now string
		switch {
		case r.String("code") == "local-network":
			now = whyOf(r)
		case !r.ok():
			now = say("cli.pair.not-answering")
		case got && h.Install == "setting-up":
			n, of, waiting := 0.0, 0.0, ""
			if h.Setup != nil {
				if h.Setup.N != nil {
					n = *h.Setup.N
				}
				if h.Setup.Of != nil {
					of = *h.Setup.Of
				}
				if h.Setup.Waiting != "" {
					waiting = say("cli.pair.waiting-for", "what", h.Setup.Waiting)
				}
			}
			now = say("cli.pair.setting-up", "n", n, "of", of, "waiting", waiting)
		default:
			now = say("cli.pair.not-set-up")
		}
		if now != last {
			who := name
			if got && h.Name != nil {
				who = *h.Name
			}
			io.Out(indent(say("cli.pair.state", "name", who, "state", now)))
			last = now
		}
		io.Sleep(5_000)
	}
}

func pair(io Io, host string) int {
	r := io.Call(js.Obj{{K: "op", V: "pair"}, {K: "address", V: host}})
	if !r.ok() {
		io.Out(whyOf(r))
		return 1
	}
	who := r.M["name"]
	if len(who) == 0 || string(who) == "null" {
		who = r.M["peer"]
	}
	grants, _ := r.Str("grants")
	io.Out(pairingLine(js.String(who), r.String("code"), grants))
	return 0
}
