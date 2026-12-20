package cli

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"slices"
	"strconv"
	"testing"

	"github.com/seams-is/taskbox/go/internal/copy"
)

// Every say("id", "slot", value, ...) in the CLI names an entry of the words, with exactly the slots its text
// has: the Go side of what TypeScript's types check for say(). An id worked out as it runs is left to the CLI tests run against it.
func TestEverySayNamesAnEntryAndItsSlots(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	fs := token.NewFileSet()
	n := 0
	for _, f := range files {
		file, err := parser.ParseFile(fs, f, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(file, func(x ast.Node) bool {
			call, ok := x.(*ast.CallExpr)
			if !ok {
				return true
			}
			if id, ok := call.Fun.(*ast.Ident); !ok || id.Name != "say" {
				return true
			}
			at := fs.Position(call.Pos())
			lit, ok := call.Args[0].(*ast.BasicLit)
			if !ok {
				// An id chosen as it runs: the CLI tests run against this CLI (test/go-cli.ts) cover it.
				return true
			}
			id, _ := strconv.Unquote(lit.Value)
			text, ok := copy.Text(id)
			if !ok {
				t.Errorf("%s: no entry %q", at, id)
				return true
			}
			want := slices.DeleteFunc(copy.Slots(text), func(s string) bool { return s == "BUG" })
			var got []string
			for i := 1; i < len(call.Args); i += 2 {
				k, ok := call.Args[i].(*ast.BasicLit)
				if !ok {
					t.Errorf("%s: a slot name isn't a literal", at)
					return true
				}
				s, _ := strconv.Unquote(k.Value)
				got = append(got, s)
			}
			slices.Sort(want)
			slices.Sort(got)
			if len(call.Args)%2 == 0 || !slices.Equal(want, got) {
				t.Errorf("%s: %s takes slots %v, given %v", at, id, want, got)
			}
			n++
			return true
		})
	}
	if n < 150 {
		t.Fatalf("found only %d calls of say", n)
	}
}
