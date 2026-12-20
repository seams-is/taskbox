package shell

import (
	"crypto/sha256"
	"encoding/hex"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/seams-is/taskbox/go/internal/cli"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
)

// The CLI's side of a job's code (source.ts): the repo the command is run in, at HEAD, or a folder, packed as one
// tar archive in a temp folder, with its size and sha256; and outputs unpacked where the person asked.

const (
	git = "/usr/bin/git"
	tar = "/usr/bin/tar"
	gb  = 1024 * 1024 * 1024
	// sourceMax is the largest code archive a job takes (limits.ts SOURCE_MAX).
	sourceMax = 2 * gb
)

// Pack is the code: dir as it is, or the repo cwd is in at HEAD; nil and "" when cwd is in no repo and no dir is
// named.
func Pack(cwd string, dir *string) (*cli.Packed, string) {
	tmp, err := os.MkdirTemp("", "taskbox-code-")
	if err != nil {
		return nil, copy.Say("source.cant-pack", "dir", cwd, "why", err.Error())
	}
	file := filepath.Join(tmp, "code.tar")
	drop := func() { os.RemoveAll(tmp) }
	fail := func(why string) (*cli.Packed, string) { drop(); return nil, why }
	commit := ""
	var what string
	if dir != nil {
		d := *dir
		if !filepath.IsAbs(d) {
			d = filepath.Join(cwd, d)
		}
		d = filepath.Clean(d)
		if st, err := os.Stat(d); err != nil || !st.IsDir() {
			return fail(copy.Say("source.not-folder", "dir", *dir))
		}
		r := run([]string{tar, "-cf", file, "-C", d, "."}, 30*time.Minute, 64_000, nil)
		if r.code != 0 {
			return fail(copy.Say("source.cant-pack", "dir", d, "why", js.Slice(js.Trim(r.stderr), 200)))
		}
		what = copy.Say("source.folder", "dir", d)
	} else {
		top := run([]string{git, "-C", cwd, "rev-parse", "--show-toplevel"}, 30*time.Second, 64_000, nil)
		if top.code != 0 {
			drop()
			return nil, ""
		}
		root := js.Trim(top.stdout)
		head := run([]string{git, "-C", root, "rev-parse", "HEAD"}, 30*time.Second, 64_000, nil)
		if head.code != 0 {
			return fail(copy.Say("source.no-commit", "root", root))
		}
		commit = js.Trim(head.stdout)
		r := run([]string{git, "-C", root, "archive", "--format=tar", "-o", file, commit}, 30*time.Minute, 64_000, nil)
		if r.code != 0 {
			return fail(copy.Say("source.archive-failed", "why", js.Slice(js.Trim(r.stderr), 200)))
		}
		dirty := run([]string{git, "-C", root, "status", "--porcelain", "--untracked-files=no"}, time.Minute, 64_000, nil)
		id := "source.repo"
		if dirty.code == 0 && js.Trim(dirty.stdout) != "" {
			id = "source.repo-dirty"
		}
		what = copy.Say(id, "root", root, "commit", js.Slice(commit, 12))
	}
	size, sum, err := hashFile(file)
	if err != nil {
		return fail(copy.Say("source.cant-pack", "dir", cwd, "why", err.Error()))
	}
	if size > sourceMax {
		return fail(copy.Say("source.too-big", "size", math.Ceil(float64(size)/(1024*1024)), "max", sourceMax/gb))
	}
	return &cli.Packed{File: file, Size: size, Sha256: sum, Commit: commit, What: copy.Say("source.what", "what", what, "size", mb(size)), Drop: drop}, ""
}

func mb(n int64) string {
	if n < 1024*1024 {
		return copy.Say("unit.kb", "n", math.Max(1, js.Round(float64(n)/1024)))
	}
	return copy.Say("unit.mb", "n", js.ToFixed(float64(n)/(1024*1024), 1))
}

func hashFile(file string) (int64, string, error) {
	f, err := os.Open(file)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	return n, hex.EncodeToString(h.Sum(nil)), err
}

// Unpack puts outputs into dir: the archive holds out/..., and what is inside out/ lands in dir. A file already
// there stops it before anything is written, named, unless force; and tar's -k keeps any that appears meanwhile.
func Unpack(archive, dir string, force bool) string {
	if !force {
		there := ""
		l := run([]string{tar, "-tf", archive}, 10*time.Minute, 64_000, func(entry string) {
			parts := strings.Split(entry, "/")
			rel := strings.Join(parts[1:], "/")
			if there != "" || rel == "" || strings.HasSuffix(rel, "/") {
				return
			}
			p := filepath.Join(dir, rel)
			if st, err := os.Lstat(p); err == nil && !st.IsDir() {
				there = p
			}
		})
		if l.code != 0 {
			return copy.Say("source.outputs-unread", "why", js.Slice(js.Trim(l.stderr), 200))
		}
		if there != "" {
			return copy.Say("out.exists", "file", there)
		}
	}
	os.MkdirAll(dir, 0o777)
	flag := "-xkf"
	if force {
		flag = "-xf"
	}
	r := run([]string{tar, flag, archive, "-C", dir, "--strip-components", "1"}, 30*time.Minute, 64_000, nil)
	if r.code != 0 {
		return copy.Say("source.outputs-unpack", "dir", dir, "why", js.Slice(js.Trim(r.stderr), 200))
	}
	return ""
}
