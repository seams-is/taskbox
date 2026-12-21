package life

import "strings"

// Images are the three repositories versions.json pins, each as its tag and its digest. versions.json is the source;
// images_test.go fails when these differ from it. (Part 3 can generate this beside cli/pins_gen.go.)
var images = []struct{ Tag, Image string }{
	{"ghcr.io/cirruslabs/ubuntu:latest", "ghcr.io/cirruslabs/ubuntu@sha256:9e9d40768b0ebc54a2f63077bfd248c69c9f9bf0246539aa3d8668f5d0b35723"},
	{"ghcr.io/cirruslabs/macos-tahoe-base:latest", "ghcr.io/cirruslabs/macos-tahoe-base@sha256:f747a1980f560701c3f91ea5559371df4d12d2ff78a4b0bf34ba2d48135bb51a"},
	{"ghcr.io/cirruslabs/macos-tahoe-xcode:latest", "ghcr.io/cirruslabs/macos-tahoe-xcode@sha256:f8315a2f627daf64ab2c4e11d29a4d267953902a16151ee28fcdd7185927c317"},
}

// Pinned are the images this release pulls, each by its digest.
func Pinned() []string {
	out := make([]string, len(images))
	for i, x := range images {
		out[i] = x.Image
	}
	return out
}

// repoOf is an image's repository: without its digest or tag (order.ts repoOf).
func repoOf(name string) string {
	if i := strings.LastIndex(name, "@sha256:"); i >= 0 && isHex(name[i+len("@sha256:"):]) {
		name = name[:i]
	}
	if i := strings.LastIndex(name, ":"); i >= 0 && !strings.ContainsAny(name[i+1:], "/:") && i+1 < len(name) {
		name = name[:i]
	}
	return name
}

func isHex(s string) bool {
	if s == "" {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

// OwnImage is an image taskbox pulled: any of its own repositories, by this release's digest or an older one's, or by
// tag. A person's own images, of any other repository, are not.
func OwnImage(name string) bool {
	r := repoOf(name)
	if r == name {
		return false
	}
	for _, x := range images {
		if r == repoOf(x.Image) || r == repoOf(x.Tag) {
			return true
		}
	}
	return false
}
