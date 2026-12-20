package shell

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A folder packed, its outputs (out/... as a job leaves them) unpacked into a folder here, a file already there
// kept unless forced; the repo at HEAD, said dirty when it is; and the refusals, as source.ts says them.
func TestPackAndUnpack(t *testing.T) {
	src := t.TempDir()
	os.MkdirAll(filepath.Join(src, "out", "sub"), 0o755)
	os.WriteFile(filepath.Join(src, "out", "a.txt"), []byte("a\n"), 0o644)
	os.WriteFile(filepath.Join(src, "out", "sub", "b.txt"), []byte("b\n"), 0o644)
	p, why := Pack("/", &src)
	if p == nil || why != "" {
		t.Fatalf("pack: %q", why)
	}
	defer p.Drop()
	if p.Commit != "" || len(p.Sha256) != 64 || !strings.HasPrefix(p.What, "the folder ") {
		t.Errorf("packed %+v", *p)
	}
	if _, why := Pack("/", ptr("/no/such/folder")); why != "--source /no/such/folder isn't a folder" {
		t.Errorf("not a folder: %q", why)
	}
	if p, why := Pack("/", nil); p != nil || why != "" {
		t.Errorf("in no repo: %v %q", p, why)
	}
	// tar -cf of "." puts ./out/...: as the agent's archive of out/ does, after the first part.
	arch := filepath.Join(t.TempDir(), "o.tar")
	if r := run([]string{tar, "-cf", arch, "-C", src, "out"}, time.Minute, 64_000, nil); r.code != 0 {
		t.Fatal(r.stderr)
	}
	dst := filepath.Join(t.TempDir(), "results")
	if why := Unpack(arch, dst, false); why != "" {
		t.Fatal(why)
	}
	if b, _ := os.ReadFile(filepath.Join(dst, "sub", "b.txt")); string(b) != "b\n" {
		t.Errorf("unpacked %q", b)
	}
	os.WriteFile(filepath.Join(dst, "a.txt"), []byte("mine\n"), 0o644)
	if why := Unpack(arch, dst, false); !strings.Contains(why, filepath.Join(dst, "a.txt")) {
		t.Errorf("a file there: %q", why)
	}
	if b, _ := os.ReadFile(filepath.Join(dst, "a.txt")); string(b) != "mine\n" {
		t.Errorf("kept %q", b)
	}
	if why := Unpack(arch, dst, true); why != "" {
		t.Fatal(why)
	}
	if b, _ := os.ReadFile(filepath.Join(dst, "a.txt")); string(b) != "a\n" {
		t.Errorf("forced %q", b)
	}
	// A repo: HEAD's files, dirty once a tracked file changes.
	repo := t.TempDir()
	for _, a := range [][]string{{"init", "-q"}, {"-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "x"}} {
		if r := run(append([]string{git, "-C", repo}, a...), time.Minute, 64_000, nil); r.code != 0 {
			t.Fatal(r.stderr)
		}
	}
	os.WriteFile(filepath.Join(repo, "f"), []byte("1"), 0o644)
	run([]string{git, "-C", repo, "add", "f"}, time.Minute, 64_000, nil)
	run([]string{git, "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "f"}, time.Minute, 64_000, nil)
	r, why := Pack(repo, nil)
	if r == nil || len(r.Commit) != 40 || strings.Contains(r.What, "uncommitted") {
		t.Fatalf("repo: %v %q", r, why)
	}
	r.Drop()
	os.WriteFile(filepath.Join(repo, "f"), []byte("2"), 0o644)
	r, _ = Pack(repo, nil)
	if r == nil || !strings.Contains(r.What, "uncommitted changes stay here") {
		t.Errorf("dirty: %+v", r)
	}
	r.Drop()
}

func ptr(s string) *string { return &s }
