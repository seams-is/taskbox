package engine

import "github.com/seams-is/taskbox/go/internal/copy"

// Where a bug is reported, and the log to attach: one constant, so every "bug to report" names the same place.
const (
	ISSUES   = "https://github.com/seams-is/taskbox/issues"
	LOG_PATH = "~/Library/Logs/taskbox/agent.log"
	BUG      = copy.Bug
)
