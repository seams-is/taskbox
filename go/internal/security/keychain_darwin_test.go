//go:build darwin

package security

import (
	"crypto/rand"
	"encoding/hex"
	"testing"
)

// The login keychain for real, under a throwaway service it deletes: CI only (TASKBOX_REAL_SECURITY=1).
func TestKeychainItem(t *testing.T) {
	needsRealSecurity(t)
	tag := make([]byte, 6)
	rand.Read(tag)
	item := KeychainItem("taskbox-test-"+hex.EncodeToString(tag), "private-key", "taskbox: test item")
	t.Cleanup(func() { item.Forget() })
	if v, ok, err := item.Read(); err != nil || ok || v != "" {
		t.Fatalf("a new item reads %q %v %v; want none", v, ok, err)
	}
	for _, want := range []string{"first", "second, written over the first", ""} {
		if err := item.Write(want); err != nil {
			t.Fatalf("write %q: %v", want, err)
		}
		if v, ok, err := item.Read(); err != nil || !ok || v != want {
			t.Fatalf("read %q %v %v; want %q", v, ok, err, want)
		}
	}
	if err := item.Forget(); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := item.Read(); err != nil || ok {
		t.Fatalf("a forgotten item reads %v %v; want none", ok, err)
	}
	if err := item.Forget(); err != nil {
		t.Fatalf("forgetting no item: %v", err)
	}
}
