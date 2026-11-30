# Fixtures

Output of real commands, with anything random or private replaced, for the code that reads it.

- `launchctl-print-running.txt`, `ps-softnet.txt`: captured on macOS 27.2.
- `ws-fence-rules.txt`, `ws-fence-loaded.txt`: golden files for the workspaces' pf rules, written by taskbox.
- `old/`, `v2.6.1-shell.ts`: copies of earlier releases' code, for tests of the update from them.
- `v2.6.1/`: v2.6.1's hop() and the code it runs, from c7d2414, for the hop contract test, and `pins.json`, its tool pins, for the move's check that v3 runs on the tools v2.6.1 copied. log.ts, the plists and the signers file are whole. Each other file is cut to what hop() runs, its parts unchanged; its imports and any part marked New are not v2.6.1's.
- `box.json`: a full box settings file for tests that need every kind set. The public `taskbox.example.json` has only what a person sets.
- `policy/`: the policy files `taskbox policy show --whole` must give for each set of settings.
- `release-key-trial.txt`, its `.sig` and `.signers`: a trial file signed with a Secure Enclave key, and a signers file that pins that key, for the release check.
- `github/conversion.json`: the example answer of `POST /app-manifests/{code}/conversions` from GitHub's OpenAPI description (github/rest-api-description, `integration-from-manifest`), its key replaced by the test. It has no `public` field.
- `se-signature/`: a real Secure Enclave signature (Touch ID, namespace taskbox-release) over `message.txt`, with its own public key, for the in-process signature check against ssh-keygen.
