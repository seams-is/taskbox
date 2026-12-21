package github

import "path/filepath"

// versions.json's pins that GitHub jobs use, written in: Go embeds only files inside its module. pins_test.go keeps
// them equal to versions.json.

// Pin is a pinned download: its version, GitHub release URL and sha256 (setup/tart.ts Pin).
type Pin struct {
	Version string `json:"version"`
	URL     string `json:"url"`
	Sha256  string `json:"sha256"`
}

// TartPin is the Tart that VM work runs (versions.json tart), at TartPath once setup fetched it.
var TartPin = Pin{"2.41.1", "https://github.com/openai/tart/releases/download/2.41.1/tart.tar.gz", "e680a734febccfce7d4e910c1f7f13fc3b00f19a181c945e2d746de3214c32c2"}

// TartPath is where setup puts the pinned Tart (setup/tart.ts tartPath).
func TartPath(support string) string {
	return filepath.Join(ToolsDir(support), "tart-"+TartPin.Version, "tart.app", "Contents", "MacOS", "tart")
}

// RunnerPins are the actions runner for each kind (versions.json runnerLinux and runner).
var RunnerPins = map[string]Pin{
	"linux": {"2.338.2", "https://github.com/actions/runner/releases/download/v2.338.2/actions-runner-linux-arm64-2.338.2.tar.gz", "670adb2f268fe21dcbb58b3db0e0aa9d5b3bddfe2c651481336e561ff86de945"},
	"macos": {"2.338.2", "https://github.com/actions/runner/releases/download/v2.338.2/actions-runner-osx-arm64-2.338.2.tar.gz", "25a065af409ffa317ab4d5a3b614dd15fc9c40f2172bc1b35a1b1258e919a388"},
}

// RunnerImage is what each warm VM runs: Cirrus Labs' public images (the same family the VM jobs use), pinned by
// digest (versions.json images linux and macosXcode). A runner VM holds the job's secrets, so it never runs a
// moving tag.
var RunnerImage = map[string]string{
	"linux": "ghcr.io/cirruslabs/ubuntu@sha256:9e9d40768b0ebc54a2f63077bfd248c69c9f9bf0246539aa3d8668f5d0b35723",
	"macos": "ghcr.io/cirruslabs/macos-tahoe-xcode@sha256:f8315a2f627daf64ab2c4e11d29a4d267953902a16151ee28fcdd7185927c317",
}
