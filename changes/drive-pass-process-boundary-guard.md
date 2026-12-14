---
release: patch
---

### Security

- On POSIX hosts, `drive-pr` now wraps every spawned pass with a per-pass `PATH` shim directory for `git`, `gh`, `glab` and `hub`, refusing direct Git pushes, direct Git merges (other than `--abort` and `--quit`), direct `git pull`, git invocations carrying an inline `alias.*` configuration, `hub`-forwarded pushes, merges and pulls, and direct forge merges from OpenCode passes, custom pass commands, Codex passes whose hook is not loaded, and script files run inside a pass. `guarded-push.ts`, the `base-sync.ts` base merge (through `start-merge.ts`), `start-merge.ts`, isolated scratch-repository tests, and a person's own session remain unaffected.
- Inside a drive pass, the pre-tool hook now also refuses non-object JSON hook payloads (`null`, arrays, and primitives) instead of letting them through.
