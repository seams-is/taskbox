package life

import (
	"os"

	"github.com/seams-is/taskbox/go/internal/agent"
	"github.com/seams-is/taskbox/go/internal/copy"
	"github.com/seams-is/taskbox/go/internal/js"
	"github.com/seams-is/taskbox/go/internal/run"
	"github.com/seams-is/taskbox/go/internal/shell"
)

// The background process is registered one way only: by Taskbox.app, with SMAppService.agent, from the plist inside
// the app. Nothing here writes a plist: the CLI starts the agent by opening the app (shell.StartViaApp, which the CLI
// and the engine share, so it isn't repeated here), and Remove unregisters it through the app.

// CLILink is the CLI's link, placed by the pkg.
const CLILink = "/usr/local/bin/taskbox"

// Label is the agent's launchd label; a dev build has its own.
func Label() string {
	if shell.Dev == "true" {
		return "is.seams.taskbox.dev.agent"
	}
	return "is.seams.taskbox.agent"
}

const openTool = "/usr/bin/open"

// UnregisterViaApp asks a new instance of the app to unregister the agent and put itself in the Trash. LaunchServices
// starts it, not this process, so it finishes after the agent it unregisters has stopped.
func UnregisterViaApp(r run.Runner, appPath string, log agent.Log) {
	if _, err := os.Stat(appPath); err != nil {
		log(copy.Say("launch.unregister-gone", "app", appPath), "", nil)
		return
	}
	res, err := r([]string{openTool, "-n", "-g", "-j", appPath, "--args", "--remove"}, run.Options{LimitMs: 30_000, MaxBytes: 16_000})
	if err == nil && res.Ok() {
		return
	}
	why := res.Stderr
	if err != nil {
		why = err.Error()
	}
	log(copy.Say("launch.unregister-failed", "app", appPath, "code", exitText(res), "why", js.Slice(js.Trim(why), 160)), "error", nil)
}
