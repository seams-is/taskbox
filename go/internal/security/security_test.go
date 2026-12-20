package security

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The port matches the TypeScript it replaces, word for word, while both exist.
func TestTeamAndRequirementMatchTypeScript(t *testing.T) {
	read := func(f string) string {
		b, err := os.ReadFile(filepath.Join("..", "..", "..", f))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	team := regexp.MustCompile(`(?m)^export const TEAM = "([A-Z0-9]{10})";$`).FindStringSubmatch(read("src/shell/update/app.ts"))
	if team == nil || team[1] != Team {
		t.Fatalf("src/shell/update/app.ts TEAM is %v; Go has %s", team, Team)
	}
	req := regexp.MustCompile("(?m)^  `(.*)`; // not copy").FindStringSubmatch(read("src/shell/security.ts"))
	if req == nil || strings.ReplaceAll(req[1], "${TEAM}", Team) != TeamRequirement {
		t.Fatalf("security.ts TEAM_REQUIREMENT is %v; Go has %s", req, TeamRequirement)
	}
}

func TestCallerCheck(t *testing.T) {
	root := t.TempDir()
	app := filepath.Join(root, "Taskbox.app")
	if err := os.MkdirAll(filepath.Join(app, "Contents", "MacOS"), 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "Link.app")
	if err := os.Symlink(app, link); err != nil {
		t.Fatal(err)
	}
	at := func(path string, err error) CodeFunc {
		return func(token []byte, req string) (string, error) {
			if req != TeamRequirement {
				t.Errorf("checked against %q, not the team requirement", req)
			}
			return path, err
		}
	}
	token := make([]byte, 32)
	refused := errors.New("refused")
	cases := []struct {
		name    string
		app     string
		standIn bool
		token   []byte
		code    CodeFunc
		want    string // "" when the caller is taken
	}{
		{"a dev build's stand-in takes anyone", app, true, nil, at("", refused), ""},
		{"a release outside an app takes nobody", "", false, token, at(app, nil), "isn't inside Taskbox.app"},
		{"no token", app, false, nil, at(app, nil), "didn't say which process"},
		{"the signature check's own words", app, false, token, at("", refused), "refused"},
		{"the app", app, false, token, at(app, nil), ""},
		{"the app's main program", app, false, token, at(filepath.Join(app, "Contents", "MacOS", "Taskbox"), nil), ""},
		{"the app by a symlink", link, false, token, at(app, nil), ""},
		{"the CLI in the same app", app, false, token, at(filepath.Join(app, "Contents", "Helpers", "taskbox"), nil), "isn't the program of"},
		{"another app of the team", app, false, token, at("/Applications/Other.app", nil), "isn't the program of"},
	}
	for _, c := range cases {
		err := CallerCheck(c.app, c.standIn, c.code)(c.token)
		got := ""
		if err != nil {
			got = err.Error()
		}
		if (c.want == "") != (got == "") || !strings.Contains(got, c.want) {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}
