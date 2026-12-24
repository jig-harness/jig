# Threads an agent opened

An agent and a person can post under one login, so a thread that login wrote
alone counts as the person's. An agent that posts a finding of its own, for
example an independent check, opens the thread with `open-thread`:

```bash
bun "<skill-dir>/../../runtime/standalone-harness.ts" -- skill resolve-review-comments open-thread <PR> --commit <sha> --path <file> --line <n> --station <what-checked> --run <run-id> --body-file finding-001.md
```

`--commit` is the full SHA of the head you read. If the head has moved,
`open-thread` refuses: read the finding again on the new head.

Reply as in any other thread. An **accepted** reply written before the push
does not close this one: once the fix is pushed, post a second answer with the
commit's full SHA and the test that failed before it.

```bash
bun "<skill-dir>/../../runtime/standalone-harness.ts" -- skill resolve-review-comments reply-to-thread <thread-node-id> --fix-commit <sha> --failing-test <path> --body-file reply-001.md
```

Name only a test you saw fail without the fix. The commit must change that
test, be on the pull request and descend from the commit the finding was
written on. History rewritten since then breaks that link and leaves the thread
to a person, so push the fix as a new commit. A later commit that undoes the
fix is not detected: look at the head before you resolve.

`open-thread` and `reply-to-thread` leave a receipt on this machine for each
comment (`agent-comments/` in the Jig home). `resolve-thread` resolves the
thread only if every comment that login wrote has a receipt and still has the
text it was posted with, and the last one is such an answer. So run all three
commands on one machine. The hidden marker `open-thread` adds is for readers
and proves nothing.

A comment a person wrote, an edited comment or one posted any other way leaves
the thread to a person: stop there and name the thread.
