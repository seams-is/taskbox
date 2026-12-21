//go:build darwin && testhooks

package main

import (
	"os"

	"github.com/seams-is/taskbox/go/internal/agent"
)

func init() {
	testAgent = func() bool {
		dir := os.Getenv("TASKBOX_TEST_AGENT")
		if dir == "" {
			return false
		}
		agent.ServeBridge(dir)
		return true
	}
}
