//go:build darwin

package security

/*
#cgo LDFLAGS: -framework Security -framework CoreFoundation
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <Security/Security.h>

// The audit token the kernel took when the peer connected (getsockopt SOL_LOCAL LOCAL_PEERTOKEN, sys/un.h).
static int peer_token(int fd, audit_token_t *token) {
	socklen_t n = sizeof *token;
	return getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, token, &n) == 0 && n == sizeof *token ? 0 : -1;
}

enum { CODE_OK, CODE_NO_CODE, CODE_NOT_SIGNED };

// security.ts codeOf, call for call: the code behind the token, checked valid against requirement, and its path.
// status is the failing call's OSStatus (0 when the path didn't fit or a CF object couldn't be made).
static int code_of(const UInt8 *token, CFIndex len, const char *requirement, char *path, CFIndex max, OSStatus *status) {
	int result = CODE_NO_CODE;
	CFDataRef data = NULL;
	CFDictionaryRef attrs = NULL;
	CFStringRef text = NULL;
	SecCodeRef code = NULL;
	SecRequirementRef req = NULL;
	CFURLRef url = NULL;
	const void *keys[1], *values[1];
	*status = 0;
	if (!(data = CFDataCreate(NULL, token, len))) goto done;
	keys[0] = kSecGuestAttributeAudit;
	values[0] = data;
	if (!(attrs = CFDictionaryCreate(NULL, keys, values, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks))) goto done;
	if ((*status = SecCodeCopyGuestWithAttributes(NULL, attrs, kSecCSDefaultFlags, &code)) != errSecSuccess) goto done;
	if (!(text = CFStringCreateWithCString(NULL, requirement, kCFStringEncodingUTF8))) goto done;
	if ((*status = SecRequirementCreateWithString(text, kSecCSDefaultFlags, &req)) != errSecSuccess) goto done;
	if ((*status = SecCodeCheckValidity(code, kSecCSDefaultFlags, req)) != errSecSuccess) {
		result = CODE_NOT_SIGNED;
		goto done;
	}
	if ((*status = SecCodeCopyPath(code, kSecCSDefaultFlags, &url)) != errSecSuccess) goto done;
	if (CFURLGetFileSystemRepresentation(url, true, (UInt8 *)path, max)) result = CODE_OK;
done:
	if (url) CFRelease(url);
	if (req) CFRelease(req);
	if (code) CFRelease(code);
	if (text) CFRelease(text);
	if (attrs) CFRelease(attrs);
	if (data) CFRelease(data);
	return result;
}
*/
import "C"

import (
	"net"
	"strings"
	"unsafe"
)

// PeerToken is the audit token of the process at the other end of c, as the kernel took it when that process
// connected (socket.ts peerToken), or nil if it can't be read. It names that process as it was then: one that has
// since exec'd or exited no longer matches it.
func PeerToken(c *net.UnixConn) []byte {
	raw, err := c.SyscallConn()
	if err != nil {
		return nil
	}
	var token C.audit_token_t
	ok := false
	if raw.Control(func(fd uintptr) { ok = C.peer_token(C.int(fd), &token) == 0 }) != nil || !ok {
		return nil
	}
	return C.GoBytes(unsafe.Pointer(&token), C.int(unsafe.Sizeof(token)))
}

// CodeOf is where the code behind token is on disk, if it is valid and meets requirement (security.ts codeOf).
func CodeOf(token []byte, requirement string) (string, error) {
	text := C.CString(requirement)
	defer C.free(unsafe.Pointer(text))
	var path [4096]C.char
	var status C.OSStatus
	var bytes *C.UInt8
	if len(token) > 0 {
		bytes = (*C.UInt8)(unsafe.Pointer(&token[0]))
	}
	switch C.code_of(bytes, C.CFIndex(len(token)), text, &path[0], C.CFIndex(len(path)), &status) {
	case C.CODE_OK:
		return strings.TrimRight(C.GoString(&path[0]), "/"), nil
	case C.CODE_NOT_SIGNED:
		return "", notSigned(int32(status))
	default:
		return "", noCode(int32(status))
	}
}
