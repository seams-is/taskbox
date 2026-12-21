//go:build darwin

package security

/*
#cgo LDFLAGS: -framework Security -framework CoreFoundation
#include <stdlib.h>
#include <Security/Security.h>

// kSecUseAuthenticationUIFail and SecKeychainSetUserInteractionAllowed are deprecated (SecItem.h, SecKeychain.h),
// and still what security.ts asks of the framework: never a prompt.
#pragma clang diagnostic ignored "-Wdeprecated-declarations"

static void no_prompts(void) { SecKeychainSetUserInteractionAllowed(false); }

// The item: a generic password by service and account, asked with user interaction turned off, so an item that
// would need a prompt fails with errSecInteractionNotAllowed instead (SecItem.h kSecUseAuthenticationUIFail).
static CFMutableDictionaryRef item_query(const char *service, const char *account) {
	CFMutableDictionaryRef q = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	CFStringRef s = CFStringCreateWithCString(NULL, service, kCFStringEncodingUTF8);
	CFStringRef a = CFStringCreateWithCString(NULL, account, kCFStringEncodingUTF8);
	if (q && s && a) {
		CFDictionarySetValue(q, kSecClass, kSecClassGenericPassword);
		CFDictionarySetValue(q, kSecAttrService, s);
		CFDictionarySetValue(q, kSecAttrAccount, a);
		CFDictionarySetValue(q, kSecUseAuthenticationUI, kSecUseAuthenticationUIFail);
	} else if (q) {
		CFRelease(q);
		q = NULL;
	}
	if (s) CFRelease(s);
	if (a) CFRelease(a);
	return q;
}

// The item's data (SecItemCopyMatching with kSecReturnData), retained for the caller to release.
static OSStatus kc_read(const char *service, const char *account, CFDataRef *out) {
	*out = NULL;
	CFMutableDictionaryRef q = item_query(service, account);
	if (!q) return errSecAllocate;
	CFDictionarySetValue(q, kSecReturnData, kCFBooleanTrue);
	CFTypeRef got = NULL;
	OSStatus st = SecItemCopyMatching(q, &got);
	CFRelease(q);
	if (st == errSecSuccess && got && CFGetTypeID(got) == CFDataGetTypeID()) *out = (CFDataRef)got;
	else if (got) CFRelease(got);
	return st;
}

// Added with its label, or its data updated when it is there already.
static OSStatus kc_write(const char *service, const char *account, const char *label, const UInt8 *bytes, CFIndex len) {
	OSStatus st = errSecAllocate;
	CFDataRef data = CFDataCreate(NULL, bytes, len);
	CFStringRef l = CFStringCreateWithCString(NULL, label, kCFStringEncodingUTF8);
	CFMutableDictionaryRef add = item_query(service, account);
	CFMutableDictionaryRef q = NULL, attrs = NULL;
	if (!data || !l || !add) goto done;
	CFDictionarySetValue(add, kSecAttrLabel, l);
	CFDictionarySetValue(add, kSecValueData, data);
	st = SecItemAdd(add, NULL);
	if (st != errSecDuplicateItem) goto done;
	st = errSecAllocate;
	q = item_query(service, account);
	attrs = CFDictionaryCreateMutable(NULL, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
	if (!q || !attrs) goto done;
	CFDictionarySetValue(attrs, kSecValueData, data);
	st = SecItemUpdate(q, attrs);
done:
	if (attrs) CFRelease(attrs);
	if (q) CFRelease(q);
	if (add) CFRelease(add);
	if (l) CFRelease(l);
	if (data) CFRelease(data);
	return st;
}

static OSStatus kc_forget(const char *service, const char *account) {
	CFMutableDictionaryRef q = item_query(service, account);
	if (!q) return errSecAllocate;
	OSStatus st = SecItemDelete(q);
	CFRelease(q);
	return st;
}
*/
import "C"

import (
	"errors"
	"sync"
	"unsafe"

	"github.com/seams-is/taskbox/go/internal/copy"
)

const itemNotFound = -25300 // errSecItemNotFound

// Never a keychain prompt from this process: an item that would need one is refused instead (security.ts turns
// user interaction off once, as the framework loads).
var noPrompts sync.Once

type keychainItem struct{ service, account, label string }

// KeychainItem is the login keychain's generic password item for service and account; label is what Keychain
// Access shows for it.
func KeychainItem(service, account, label string) Item {
	return &keychainItem{service, account, label}
}

func refused(status C.OSStatus) error {
	return errors.New(copy.Say("security.keychain", "status", int(status)))
}

// cstrs are C copies of strings, freed by the func it returns.
func cstrs(s ...string) ([]*C.char, func()) {
	out := make([]*C.char, len(s))
	for i, x := range s {
		out[i] = C.CString(x)
	}
	return out, func() {
		for _, p := range out {
			C.free(unsafe.Pointer(p))
		}
	}
}

func (k *keychainItem) Read() (string, bool, error) {
	noPrompts.Do(func() { C.no_prompts() })
	c, free := cstrs(k.service, k.account)
	defer free()
	var data C.CFDataRef
	st := C.kc_read(c[0], c[1], &data)
	if st == itemNotFound {
		return "", false, nil
	}
	if data == 0 {
		return "", false, refused(st)
	}
	defer C.CFRelease(C.CFTypeRef(data))
	n := C.CFDataGetLength(data)
	if n == 0 {
		return "", true, nil
	}
	return string(C.GoBytes(unsafe.Pointer(C.CFDataGetBytePtr(data)), C.int(n))), true, nil
}

func (k *keychainItem) Write(value string) error {
	noPrompts.Do(func() { C.no_prompts() })
	c, free := cstrs(k.service, k.account, k.label)
	defer free()
	b := []byte(value)
	var p *C.UInt8
	if len(b) > 0 {
		p = (*C.UInt8)(C.CBytes(b))
		defer C.free(unsafe.Pointer(p))
	}
	if st := C.kc_write(c[0], c[1], c[2], p, C.CFIndex(len(b))); st != 0 {
		return refused(st)
	}
	return nil
}

func (k *keychainItem) Forget() error {
	noPrompts.Do(func() { C.no_prompts() })
	c, free := cstrs(k.service, k.account)
	defer free()
	if st := C.kc_forget(c[0], c[1]); st != 0 && st != itemNotFound {
		return refused(st)
	}
	return nil
}
