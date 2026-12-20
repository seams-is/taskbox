package agent

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"hash"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/peer"
)

// Bytes that travel beside a signed message (upload.ts): a job's code going to the box, and its outputs coming back.
// The message names their size and sha256; the bytes stream to a file, hashed as they come, and are kept only if
// both match.

const (
	StageMs        = 60 * 60_000 // code sent ahead of its job waits this long for the job that takes it
	stagedFilesMax = 10
	stagedBytesMax = peer.SourceMax
	DiskFloorGB    = 10
)

var shaRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

// Archives still coming, by the folder they go to: counted against that Mac's share before they land.
var (
	comingMu sync.Mutex
	coming   = map[string][2]int64{}
)

func count(dir string, files, bytes int64) {
	comingMu.Lock()
	defer comingMu.Unlock()
	c := coming[dir]
	n := [2]int64{c[0] + files, c[1] + bytes}
	if n[0] <= 0 {
		delete(coming, dir)
	} else {
		coming[dir] = n
	}
}

// Incoming is an archive streaming to its file.
type Incoming struct {
	File   string
	Size   int64
	Sha256 string
	f      *os.File
	h      hash.Hash
	got    int64
	part   string
	over   bool
	ended  bool
}

func NewIncoming(file string, size int64, sha string) (*Incoming, error) {
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return nil, err
	}
	b := make([]byte, 4)
	rand.Read(b)
	part := file + "." + hex.EncodeToString(b) + ".part"
	f, err := os.OpenFile(part, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, err
	}
	count(filepath.Dir(file), 1, size)
	return &Incoming{File: file, Size: size, Sha256: sha, f: f, h: sha256.New(), part: part}, nil
}

func (in *Incoming) end() {
	if in.ended {
		return
	}
	in.ended = true
	count(filepath.Dir(in.File), -1, -in.Size)
}

// Write writes at once, so a sender faster than the disk waits on the socket rather than in memory.
func (in *Incoming) Write(b []byte) {
	if in.over {
		return
	}
	if in.got+int64(len(b)) > in.Size {
		in.over = true
		return
	}
	in.f.Write(b)
	in.h.Write(b)
	in.got += int64(len(b))
}

// Done is whether every byte named has come, or more than that.
func (in *Incoming) Done() bool { return in.over || in.got == in.Size }

// Finish puts the file in place, or says why not, leaving nothing behind.
func (in *Incoming) Finish() string {
	in.end()
	in.f.Close()
	why := ""
	switch {
	case in.over:
		why = copy.Say("upload.too-many")
	case in.got != in.Size:
		why = copy.Say("upload.short", "got", in.got, "size", in.Size)
	case hex.EncodeToString(in.h.Sum(nil)) != in.Sha256:
		why = copy.Say("upload.mismatch")
	}
	if why != "" {
		os.Remove(in.part)
	} else if err := os.Rename(in.part, in.File); err != nil {
		os.Remove(in.part)
		return err.Error()
	}
	return why
}

// Abort drops what came.
func (in *Incoming) Abort() {
	in.end()
	in.f.Close()
	os.Remove(in.part)
}

// ReadFrom streams r in: false and the error when the stream broke off.
func (in *Incoming) Stream(r io.Reader) error {
	b := make([]byte, 64*1024)
	for {
		n, err := r.Read(b)
		if n > 0 {
			in.Write(b[:n])
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// ArchiveProblem says why size and sha256 (JSON values as read) can't name an archive taskbox takes; "" when they can.
func ArchiveProblem(size, sha json.RawMessage) string {
	var n float64
	if len(size) == 0 || size[0] == '"' || json.Unmarshal(size, &n) != nil || n != math.Trunc(n) || n < 1 {
		return copy.Say("upload.size-whole")
	}
	if n > peer.SourceMax {
		return copy.Say("upload.too-big", "size", math.Ceil(n/(1<<20)), "max", peer.SourceMax/(1<<30))
	}
	var s string
	if !isString(sha) || json.Unmarshal(sha, &s) != nil || !shaRe.MatchString(s) {
		return copy.Say("upload.sha-shape")
	}
	return ""
}

// FreeBytes is the free bytes where dir is, as the file system counts them; false when unread.
func FreeBytes(dir string) (int64, bool) {
	var s syscall.Statfs_t
	if syscall.Statfs(dir, &s) != nil {
		return 0, false
	}
	return int64(s.Bavail) * int64(s.Bsize), true
}

// StagingProblem says why code of size can't be staged at file now; "" when it can. From a paired Mac (peer not
// ""), its archives waiting here stay within the staged bounds; from anyone, taking it leaves DiskFloorGB free.
func StagingProblem(file string, size int64, me, peerName string, free func(dir string) (int64, bool)) string {
	dir := filepath.Dir(file)
	if peerName != "" {
		comingMu.Lock()
		c := coming[dir]
		comingMu.Unlock()
		files, bytes := c[0], c[1]
		if es, err := os.ReadDir(dir); err == nil {
			for _, e := range es {
				if e.Type().IsRegular() && strings.HasSuffix(e.Name(), ".tar") && filepath.Join(dir, e.Name()) != file {
					if st, err := os.Stat(filepath.Join(dir, e.Name())); err == nil {
						files++
						bytes += st.Size()
					}
				}
			}
		}
		if files+1 > stagedFilesMax || bytes+size > stagedBytesMax {
			return copy.Say("bounds.staged-full", "peer", peerName, "me", me, "held", peer.SizeText(bytes), "files", stagedFilesMax, "max", peer.SizeText(stagedBytesMax))
		}
	}
	if free == nil {
		free = FreeBytes
	}
	if f, ok := free(nearest(dir)); ok && f-size < DiskFloorGB*1e9 {
		return copy.Say("bounds.no-room-code", "me", me, "free", peer.SizeText(max(0, f)), "size", peer.SizeText(size), "floor", copy.Say("unit.gb", "n", DiskFloorGB))
	}
	return ""
}

func nearest(dir string) string {
	for d := dir; ; d = filepath.Dir(d) {
		if _, err := os.Stat(d); err == nil || filepath.Dir(d) == d {
			return d
		}
	}
}

// Sweep removes files under dir (and depth folders down) older than StageMs.
func Sweep(dir string, now int64, depth int) {
	es, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range es {
		p := filepath.Join(dir, e.Name())
		if e.IsDir() && depth > 0 {
			Sweep(p, now, depth-1)
		} else if e.Type().IsRegular() {
			if st, err := os.Stat(p); err == nil && now-st.ModTime().UnixMilli() > StageMs {
				os.Remove(p)
			}
		}
	}
}

// ChunkOf is up to max bytes of a file from offset, ending at a line's end where it can: an item's log in turns.
func ChunkOf(file string, offset int64, maxN int) (string, int64) {
	if maxN == 0 {
		maxN = 64 * 1024
	}
	f, err := os.Open(file)
	if err != nil {
		return "", offset
	}
	defer f.Close()
	b := make([]byte, maxN)
	n, _ := f.ReadAt(b, offset)
	end := n
	if n == maxN {
		for i := n - 1; i >= 0; i-- {
			if b[i] == '\n' {
				end = i + 1
				break
			}
		}
	}
	return toWellFormed(b[:end]), offset + int64(end)
}

// toWellFormed reads bytes as Node's utf8 decode does: each byte that isn't part of valid UTF-8 becomes U+FFFD.
func toWellFormed(b []byte) string { return strings.ToValidUTF8(string(b), "�") }

// HashFile is a file's size and sha256.
func HashFile(file string) (int64, string, error) {
	f, err := os.Open(file)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return 0, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}
