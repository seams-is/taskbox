package service

import (
	"bufio"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/engine"
	"github.com/seams-is/taskbox/go/internal/js"
)

// The background process's own state crosses between the languages both ways too: the state file's shell record
// (agent.Save) and the bound account (binding.json). Go writes each, reads it back the same, and writes the files'
// bytes to TASKBOX_SHELL_BOTH_WAYS for test/state-both-ways.test.ts to read with TypeScript's own readers, write
// again with its own writers and compare byte for byte.
func TestShellStateBothWays(t *testing.T) {
	self := engine.Self{ID: "machine_0123456789abcdef0123456789abcdef", Name: "box <&>   ü", UID: 501}
	records := []*agent.ShellRecord{
		agent.FreshShell(),
		{Addresses: map[string]string{"machine_b": "100.64.0.2", "machine_a": "box.local:7787"}, Certs: map[string]string{"machine_a": "MIIB<&>+/="}, Starts: []int64{1_900_000_000_000, 1_900_000_060_000}, Running: true, Boot: "{ sec = 1, usec = 2 }", Handover: "lost", Instance: "6f1c1d1e-0000-4000-8000-000000000001"},
		{Addresses: map[string]string{}, Starts: []int64{}, Boot: "b", Handover: "ecdsa-sha2-nistp256 AAAA\"quoted\"\n"},
	}
	accounts := []engine.Account{{UID: 501, GUID: "ABCDEF01-2345-6789-ABCD-EF0123456789", Name: "studio"}, {UID: 502, GUID: "00000000-0000-0000-0000-000000000001", Name: "ü <&> \"x\""}}
	dir := t.TempDir()
	var out *bufio.Writer
	if p := os.Getenv("TASKBOX_SHELL_BOTH_WAYS"); p != "" {
		f, err := os.Create(p)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		out = bufio.NewWriter(f)
		defer out.Flush()
	}
	line := func(kind string, text []byte) {
		if out != nil {
			out.Write(js.Marshal(js.Obj{{K: "kind", V: kind}, {K: "text", V: string(text)}}))
			out.WriteByte('\n')
		}
	}
	for i, r := range records {
		path := filepath.Join(dir, "s", string(rune('a'+i)), "state.json")
		if err := agent.Save(path, engine.Create(self, "4.0.0"), r); err != nil {
			t.Fatal(err)
		}
		got, err := agent.Load(path, self, "4.0.0", 1_900_000_100_000)
		if err != nil || got == nil || got.Damaged != nil {
			t.Fatalf("Go can't read the state it saved: %v %+v", err, got)
		}
		if !reflect.DeepEqual(got.Shell, r) {
			t.Errorf("the shell record came back as %+v, not %+v", got.Shell, r)
		}
		text, _ := os.ReadFile(path)
		line("state", text)
	}
	for i, a := range accounts {
		user := filepath.Join(dir, "b", string(rune('a'+i)), "binding.json")
		b := FileBinding(user, filepath.Join(dir, "no-machine-binding"), os.Getuid())
		b.Write(a)
		if got := b.Read(); got == nil || *got != a {
			t.Errorf("the binding came back as %+v, not %+v", got, a)
		}
		text, _ := os.ReadFile(user)
		line("binding", text)
	}
}
