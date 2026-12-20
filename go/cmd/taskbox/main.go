//go:build darwin

// taskbox in Go, stage 0 of the port from TypeScript: only what proves the release path and
// the caller check. Stage 1 grows the real CLI here, behind the same socket protocol as the TypeScript one.
package main

import (
	"fmt"
	"os"
	"runtime"
	"strings"

	"github.com/seams-is/taskbox/go/internal/security"
)

const usage = `usage:
  taskbox help
  taskbox self-test caller team | =REQUIREMENT
      connect to itself over a local socket and run the caller check on its own code signature: against
      taskbox's Developer ID team, or a requirement in codesign's language
`

func main() {
	a := os.Args[1:]
	switch {
	case len(a) == 0 || len(a) == 1 && a[0] == "help":
		fmt.Print(usage)
	case len(a) == 3 && a[0] == "self-test" && a[1] == "caller" && (a[2] == "team" || strings.HasPrefix(a[2], "=")):
		req := strings.TrimPrefix(a[2], "=")
		if a[2] == "team" {
			req = security.TeamRequirement
		}
		path, err := security.CheckSelf(req)
		if err != nil {
			fmt.Fprintf(os.Stderr, "caller check failed (%s): %v\n", runtime.GOARCH, err)
			os.Exit(1)
		}
		fmt.Printf("caller check passed (%s): %s meets %s\n", runtime.GOARCH, path, req)
	default:
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
}
