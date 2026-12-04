# Releases

## Signing releases (maintainers only)

Only the person publishing taskbox releases signs them, with `taskbox sign`. People who install and use taskbox never sign anything and need none of its tooling. Signing is moving out into its own small maintainer tool, separate from the app and the CLI.

The release key lives in the Secure Enclave. Apple's `/usr/bin/ssh-keygen` signs with it through `/usr/lib/ssh-keychain.dylib`. Homebrew OpenSSH is not needed. If it is installed and first on PATH, it breaks Apple's `UseKeychain` option in `~/.ssh/config`; taskbox does not need it, and `brew uninstall openssh` restores Apple's ssh. Hardware security keys such as YubiKeys are not supported for signing.
