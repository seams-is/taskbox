// Shared lines: bugs, reports and the labels of the Now / Did / Next record.
// Every line taskbox prints here lives in this folder. Edit the words; keep the ${...} parts.

export const common = {
  // A bug in taskbox, and the report that asks for it
  report: (issues: string) => `Report it at ${issues} with the output of taskbox status --json.`,
  bug: (report: string) => `This is a bug in taskbox. ${report}`,
  bugIfStays: (report: string) => `If this stays, it is a bug in taskbox. ${report}`,
  updateOrBug: (report: string) => `If an update is running, wait for it to finish: type taskbox status -w to follow it. If none is running, this is a bug in taskbox. ${report}`,
  updateOrBugLine: (issues: string) => `Wait for any update to end. If none is running, it is a bug: report it at ${issues}.`,
  sameReleaseBug: (report: string) => `Update taskbox on this controller and on the box. If both run the same release, this is a bug in taskbox. ${report}`,
  // The Now / Did / Next record each command's --json ends with. Text leaves out the labels; a generic line goes.
  nowLabel: "Now: ",
  didLabel: "Did: ",
  nextLabel: "Next: ",
  nothingChanged: "Nothing changed.",
  nothingToDo: "Nothing to do.",
  updateFix: "Switch to your admin user and type taskbox update.",
  // Asking for the admin password
  switchToAdmin: (command: string) => `Switch to your admin user and type taskbox ${command}.`,
  needsAdminPassword: (command: string) => `taskbox ${command} needs your admin password.`,
  sudoPasswordPrompt: "Password for %u: ",
  // Names
  theServiceAccount: "the service account",
  // What every user may read of the box's state
  serviceFolder: "the service account's folder",
  redacted: "[redacted]",
  sharedNoServiceAccount: "there is no service account",
  sharedParentNotRoots: (folder: string) => `${folder} isn't root's alone`,
  sharedFolderNotServices: (folder: string) => `${folder} isn't the service account's alone`,
  sharedFolderMissing: (folder: string) => `${folder} isn't there`,
  sharedFileNotServices: (file: string) => `${file} isn't the service account's alone`,
} as const;
