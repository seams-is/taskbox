# Fixtures

Output of real commands, with anything random or private replaced, for the code that reads it.

- `v2.6.1/`: v2.6.1's hop() and the code it runs, from c7d2414, for the release path test: what the release workflow publishes is what v2.6.1 reads. log.ts, the plists and the signers file are whole. Each other file is cut to what hop() runs, its parts unchanged; its imports and any part marked New are not v2.6.1's.
- `release-key-trial.txt`, its `.sig` and `.signers`: a trial file signed with a Secure Enclave key, and a signers file that pins that key, for the release check.
- `github/conversion.json`: the example answer of `POST /app-manifests/{code}/conversions` from GitHub's OpenAPI description (github/rest-api-description, `integration-from-manifest`), its key replaced by the test. It has no `public` field.
- `se-signature/`: a real Secure Enclave signature (Touch ID, namespace taskbox-release) over `message.txt`, with its own public key, for the in-process signature check against ssh-keygen.
