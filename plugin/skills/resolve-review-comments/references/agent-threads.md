# Threads an agent opened

An agent and a person can post under one login, so a thread that login wrote
alone counts as the person's. An agent that posts a finding of its own, for
example an independent check, opens the thread with `open-thread`, which marks
the comment as the agent's:

```bash
bun "<skill-dir>/../../runtime/standalone-harness.ts" -- skill resolve-review-comments open-thread <PR> --path <file> --line <n> --station <what-checked> --run <run-id> --body-file finding-001.md
```

After the fix is pushed, answer with the commit's full SHA and the test that
failed before it. The commit must change that test:

```bash
bun "<skill-dir>/../../runtime/standalone-harness.ts" -- skill resolve-review-comments reply-to-thread <thread-node-id> --fix-commit <sha> --failing-test <path> --body-file reply-001.md
```

Name only a test you saw fail without the fix. `resolve-thread` then resolves
the thread if every comment that login wrote carries a marker that verifies and
the commit is still on the pull request. Both markers are signed with a secret
of this machine (`agent-comment-secret` in the Jig home), over the comment and
its text, so run all three commands on one machine. A copied marker, an edited
comment or a comment written any other way leaves the thread to a person: stop
there and name the thread. Never add a marker by hand.
