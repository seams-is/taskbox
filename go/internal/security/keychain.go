package security

// Item is one generic password item in the login keychain (security.ts KeychainItem). The agent made it, so macOS
// lets only code with the agent's own signature read it without asking (the item's access list); anything else
// would need a prompt, which is turned off, so it is refused. Read: the value, and ok false when there is none; err
// when the keychain couldn't say (locked, or refused), so a failed read is never taken for no item. Tests pass a
// fake; KeychainItem (keychain_darwin.go) is the real one.
type Item interface {
	Read() (value string, ok bool, err error)
	Write(value string) error
	Forget() error
}
