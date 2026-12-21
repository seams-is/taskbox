package github

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sync"

	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/security"
)

// The App's record and key (setup/github.ts). The record stays in the user's own taskbox folder (0700, 0600), and
// its private key in the login keychain, readable without a prompt only by taskbox's own background process.

// Org is a GitHub org's name.
var Org = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,38}$`)

// Record is the App this Mac made: its org, ID and slug (app.json).
type Record struct {
	Org   string
	AppID int64
	Slug  string
}

// KeyItem is the real keychain item the App's key is kept in; name is the install's folder name (taskbox, or
// taskbox-dev in a dev build).
func KeyItem(name string) security.Item {
	return security.KeychainItem(name+"-github-app", "private-key", copy.Say("github.key-label"))
}

// KeychainKey is the App's key in item, kept in memory once read; a failed read isn't kept.
func KeychainKey(item security.Item) Key { return &keychainKey{item: item} }

type keychainKey struct {
	mu    sync.Mutex
	item  security.Item
	known bool
	pem   string
	has   bool
}

func (k *keychainKey) Read() (string, bool, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if !k.known {
		pem, ok, err := k.item.Read()
		if err != nil {
			return "", false, err
		}
		k.known, k.pem, k.has = true, pem, ok
	}
	return k.pem, k.has, nil
}

func (k *keychainKey) Write(pem string) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.known = false
	if err := k.item.Write(pem); err != nil {
		return err
	}
	k.known, k.pem, k.has = true, pem, true
	return nil
}

func (k *keychainKey) Forget() error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.known = false
	if err := k.item.Forget(); err != nil {
		return err
	}
	k.known, k.pem, k.has = true, "", false
	return nil
}

// Dir is where the App's record is kept.
func Dir(support string) string { return filepath.Join(support, "github") }

// Connected is the App's record and key.
type Connected struct {
	Rec Record
	Pem string
}

// ReadGithub is the App's record and key; nil and "" when GitHub isn't connected here; or why the key couldn't be
// read now. Up to rc.6 the key was a file beside the record (app.pem): it moves into the keychain the first time it
// is read, and the file goes. If the keychain won't keep it, the file stays and is used, and the move is tried at
// the next read.
func ReadGithub(support string, key Key) (*Connected, string) {
	raw, err := os.ReadFile(filepath.Join(Dir(support), "app.json"))
	if err != nil {
		return nil, ""
	}
	var rec struct {
		Org   any `json:"org"`
		AppID any `json:"appId"`
		Slug  any `json:"slug"`
	}
	if json.Unmarshal(raw, &rec) != nil {
		return nil, ""
	}
	org, _ := rec.Org.(string)
	id, ok := safeInt(rec.AppID)
	slug, isStr := rec.Slug.(string)
	if !Org.MatchString(org) || !ok || !isStr {
		return nil, ""
	}
	c := &Connected{Rec: Record{Org: org, AppID: id, Slug: slug}}
	file := filepath.Join(Dir(support), "app.pem")
	pem, has, err := key.Read()
	if err != nil {
		return nil, copy.Say("github.key-unread", "why", err.Error())
	}
	if has {
		os.Remove(file)
		c.Pem = pem
		return c, ""
	}
	b, err := os.ReadFile(file)
	if err != nil {
		return nil, ""
	}
	c.Pem = string(b)
	// Kept as it was, the file, until the keychain takes it.
	if key.Write(c.Pem) == nil {
		os.Remove(file)
	}
	return c, ""
}
