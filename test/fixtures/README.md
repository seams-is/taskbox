# Fixtures

Output of real commands, with anything random or private replaced, for the code that reads it.

- `release-key-trial.txt`, its `.sig` and `.signers`: a trial file signed with a Secure Enclave key, and a signers file that pins that key, for the release check.
- `github/conversion.json`: the example answer of `POST /app-manifests/{code}/conversions` from GitHub's OpenAPI description (github/rest-api-description, `integration-from-manifest`), its key replaced by the test. It has no `public` field.
- `se-signature/`: a real Secure Enclave signature (Touch ID, namespace taskbox-release) over `message.txt`, with its own public key, for the in-process signature check against ssh-keygen.
- `rc5-watch.json`: a watch line as the v4.0.0-rc.5 background process sends it (its engine's view of a box with a paired Mac, a host job asking and a job starting), for the app's decoder while an upgrade runs the old agent beside the new app.
- `proc-self-status.txt`: the head of Linux's `/proc/self/status` (proc(5)), its numbers made up, for reading `VmRSS`.
