# drive-pr consistency checklist

For contributors changing this skill. drive-pr changes more often than any
other part of the drive loop: `SKILL.md`, the `drive-pr-*.test.ts` suite,
`references/terminal-states.md` and `harness:skills/drive-pr/lib/state/**` see the most
churn. Drift between documentation and code across these files is the
recurring defect. When touching this skill, check:

- **State, lock and lease constants stay in sync with their consumers.** These
  values are not duplicated across every file: state shape lives in
  `harness:skills/drive-pr/lib/state/schema.ts`, the database's tables and their version in
  `harness:skills/drive-pr/lib/state/db.ts` (a change adds a migration, says whether it is
  additive, and adds the table's entry to the records registry,
  `../../shared/records/registry-machine.ts`), lock timing in
  `harness:skills/drive-pr/lib/state/lock.ts`, lease timing in
  `harness:skills/drive-pr/lib/state/lease-model.ts`, the mailbox's directives, outbox
  statuses and line fields in `harness:skills/drive-pr/lib/state/mailbox-values.ts` (the
  Jig Protocol's mailbox chapter is generated from it, and
  `mailbox-values.test.ts` holds it to the parsers), and the
  terminal-state set in `harness:skills/drive-pr/lib/status/terminal-states.ts`.
  The [drive end states and exit codes](../../../protocol/drive-exits.md)
  chapter is generated from that table. Its gate checks the held operational
  restatement in `SKILL.md` and in the references a held phrase moved to
  with its section (each chapter's held list names the file), the code's
  emitters and the dispatcher's reads;
  the `terminal-states*.test.ts` mutation suites exercise that gate.
  If a change touches a state or timeout, verify its actual consumers and
  documentation.
- **New subprocess calls register for group cancellation.** A new `run()`
  call under `harness:skills/drive-pr/**` (`shared/drive/proc.ts`) either passes `timeoutSec`
  for a bounded deadline, or `detached` + `onSpawn` for a process the caller
  intentionally runs long and cancels itself (for example the driver's pass
  command). A call using neither can outlive the driver. A raw
  `node:child_process` `spawn`/`spawnSync` has no `timeoutSec` option; route
  it through `run()` instead of hand-rolling a deadline.
- **The changed transition has test coverage.** The `drive-pr-*.test.ts`
  suite (or the relevant sibling `*.test.ts`) covers the state transition
  or script behavior the change touches. If the same file is being edited
  again in the same review cycle, consider whether the state machine should be
  consolidated rather than patched further.
- **Run the suite from the repository root and check the protocol chapter.**
  Run `bun run test tools/drive-pr` from the repository root (the root
  `bunfig.toml` supplies the preloads), never from the plugin cache, and run
  `bun tools/protocol/generate.ts --check` so the
  [drive exit chapter](../../../protocol/drive-exits.md), its held operational
  restatement, the emitters and the dispatcher's reads stay in sync. When a
  script's behaviour changes, search `SKILL.md` and `references/` for sentences
  that state the old behaviour in the same edit.
- **A drive's outbound calls get their deadline from `shared/drive/proc.ts`**
  (`ghCall`, or `run` with a `timeoutSec`): an unbounded call is a silent
  stall, not an error, and nothing upstream can end it.
- **A once-per-pass step is skipped only under a predicate that makes the
  skip safe.** "The next pass will run it" holds only when there is a next
  pass, and every terminal verdict, `CONVERGED` included, ends the drive. A
  skip gated only on the pass's own flags is therefore a permanent drop: an
  unreadable liveness probe that skips the replied-thread sweep, followed by
  a verdict that does not re-arm, lets one failed `gh` call leave threads
  unresolved. Where no narrower proof of safety exists, end the pass as
  `INDETERMINATE` (exit `1`) so the caller runs it again. `CONVERGED`'s
  `--no-count` re-read is a skip this permits: `sweepRanAndFailed` tells a
  sweep that was never attempted (certifies) from one that was attempted and
  failed (withholds `CONVERGED`).

All paths are relative to the skill directory.
