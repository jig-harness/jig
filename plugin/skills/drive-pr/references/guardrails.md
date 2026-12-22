# drive-pr: guardrails in full

## Contents

- [Guardrails](#guardrails)

Every guardrail of the drive in full. [`SKILL.md`](../SKILL.md) § Guardrails keeps the list in short form. Commands write this skill's directory, the one holding `SKILL.md`, as `<skill-dir>`: replace it with that absolute path before running one.

## Guardrails

**exact** — These operational invariants apply in every mode, including judgment steps.

- **Never declare convergence from a thread count.** `drive-status.ts` owns that
  decision and gates it on the posting reviewer's check-run for the exact head.
- **Never push with a bare `git push`.** `guarded-push.ts` re-checks liveness at
  the instant of the push; `drive.ts`'s pre-pass check cannot cover the minutes
  in between. It also refuses (exit `17`) while a mailbox `hold-push` directive
  is active, including one that lands during the pre-push hook — see § The
  drive mailbox. Do not work around that refusal with a
  bare `git push`; clear the hold instead.
- **Never edit an installed dependency.** Do not change a file under
  `node_modules` or in the package manager's cache: on most machines the
  install links those files from one shared cache into every worktree, so an
  edit there changes the dependency for every other worktree on the machine.
  Change a dependency's behaviour only through a version bump in the
  manifest and lockfile, or through a patch committed to the repository
  (Bun: `bun patch <package>`, then `bun patch --commit <package>`; the private copy
  `bun patch` makes may keep a read-only mode, and its files, no longer
  shared, can be made writable before you edit them; other package
  managers have equivalents, such as `pnpm patch`. For `patch-package`,
  first make a private copy to edit, then generate the committed patch from
  that copy; never edit the installed package).
  When a check says an installed dependency is modified (it does not match
  its published bytes), remove this worktree's `node_modules` and reinstall
  with the repository's declared package manager from a clean source; never refresh a vendored
  copy from it. Other worktrees holding the same modified file report it
  the same way and reinstall too. A vendored copy that is stale against an
  installed dependency that verifies, or that was just reinstalled, is
  refreshed with its regenerate command as usual.
- **Never hand-assemble the round finish.** `finish-round.ts` is step 6 — the
  push, the stamp, the head-sync wait, the drain — in one command, because
  each step of that ordering is one an agent gets wrong by hand.
  The guardrails below describe the mechanics it drives; they bind you directly
  only when you are settling one of its refusals by hand.
- **Never unpark unanswered items outside the `wide` exception (§ Autonomy).**
  A re-arm may repair a conflict while the questions stay parked; hand back
  with the decisions framed once that repair is done or its budget is spent.
- **Never park outside the registry's classes.** A question no class covers
  is yours to decide and record (§ 4, § 8); the park refuses it anyway.
- **Never resolve an `accepted` thread before its push lands, and never call
  `resolve-thread.ts` directly on a held item.** `resolve-held-thread.ts`
  verifies `--pushed-sha` against the PR's live head *and* this worktree's
  clean HEAD, and — atomically, via `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state claim-held --kind
  thread` — that the hold's recorded round still matches the current one
  *and* `--pushed-sha` equals **this hold's own** recorded `verifiedSha`.
  Round equality alone is not enough: it only advances when a counting
  `drive-status.ts` gate runs, so a push that lands without one reads as a
  match even though it was never the push the hold was waiting on — the stamp
  is what actually closes that. Per-hold rather than PR-global because this
  state is shared by every driver of the PR, so one pointer vouched for
  holds whose fix a push never contained. The raw mutation has
  no notion of which push justifies it either way. Just before resolving, it
  re-reads the thread and refuses (restoring the hold) when anything landed
  after the held reply, with narrow exceptions for the reviewer bots'
  automated follow-up, which otherwise wins that race on every drain: a thread **already resolved** on GitHub drains without a
  mutation, and a later comment that is **transparent** is compatible with
  the hold: no line opens with an outcome token, and it carries its author's
  confirmation marker (CodeRabbit's measured one whether or not
  `review.bots` lists it), or its author is in the effective reviewer bot list and it
  carries that bot's chat marker and none of its finding shape (a severity
  line, read by a format known to be the bot's: declared in
  `review.severity_formats`, or built in). Any other later comment — human, an unlisted bot's chat reply, an
  unrecognized body, an acknowledgement that embeds a finding — still
  refuses.
- **Never answer a transparent comment, and never assert one.** A bot's
  confirmation or finding-free acknowledgement after a held reply is not
  work: do not triage it or reply to it. No override lets you declare a
  comment harmless: one the predicate cannot classify is a newer comment and
  is triaged. A guard that refuses a state you verified is a
  [`/jig:reflect`](../../reflect/SKILL.md) finding about the guard, filed in the
  same round. Park the item (§ 4) under the class the guard protects when
  `park` accepts it; if `park` refuses a thread the arbiter ruled on, follow
  the recorded ruling or record a new one with `rule`, and do not retry under
  another class.
- **Never keep the held batch in context alone.** `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr drive-state hold` at
  reply time, `held` to read it back. Releasing differs by kind: a `finding`
  needs an explicit `release-held --key K --token T` after
  `answer-summary-finding.ts` succeeds; a `thread`'s own successful
  `resolve-held-thread.ts` already removed it via `claim-held` — do not call
  `release-held` on one.
- **Never dispatch a held finding's external mutation without a live claim.**
  `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr portable claim-held [PR] --kind finding --key K` first — a
  non-zero exit means do not call `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr answer-summary-finding` for that key,
  full stop, but the exits are not interchangeable: `1` usually means another
  driver's live claim (safe to continue with a different key) or a
  `--pushed-sha` that is not this hold's own (reconcile via § 3), but it also
  fires when the coordination lock itself couldn't be acquired — a
  coordination-level fault, not per-key contention, so a `1` that recurs
  across several different keys in one pass should make you stop and inspect
  rather than skip through the whole batch.
  `4` means the key is absent from `held` (re-read the batch before
  continuing — do not assume it is "already finished"), `3` means the state
  file itself could not be read (stop the round and inspect; do not keep
  looping on unreadable state). A `thread`'s claim is folded into
  `resolve-held-thread.ts` itself (above) — there is no separate call to make.
- **Never skip or scale down a demanded verification step on your own
  judgment.** Question it, on the record (`verification-fit.ts`, § 5) — then
  run it as emitted. The catalog relaxes by reviewed edit, not by per-round
  discretion.
- **Never `APPROVE` or `REQUEST_CHANGES`, and never mark a PR Ready except through
  `mark-ready.ts` (§ 7).**
