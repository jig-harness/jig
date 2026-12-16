# do-item: dispatched passes, headless runners, and scripts reference

## Contents

- [Headless runners](#headless-runners)
- [Dispatched passes](#dispatched-passes)
- [Scripts reference](#scripts-reference)

The full rules for dispatched headless passes, custom headless runners, and
the complete script inventory for [`SKILL.md`](../SKILL.md). Run every command
from the root of the repository the issue belongs to. `<skill-dir>` stands
for the directory holding `do-item`'s `SKILL.md` (`${CLAUDE_SKILL_DIR}` in
`SKILL.md`); a reference page is never substituted, so replace it with that
absolute path yourself.

## Headless runners

A consumer may run this skill unattended inside its own runner. That
runner's integration replaces each point where this skill asks the user (the
Step 4b choice, an ambiguous requirement, a `hitl` clarification, the
pre-push "cannot tell" branch) with its own escalation channel, and may
report the milestones the skill already passes (issue fetched, plan ready,
delegated, pre-PR review, PR opened). Payloads sent to a runner carry
references (paths, commit hashes, PR and issue links), never file contents.
Without such a runner, ask as in [Asking the user](../SKILL.md#asking-the-user).

## Dispatched passes

`jig dispatch` starts this skill as a headless pass for an item assigned to
the factory identity, or an unassigned one from the repository's ready pool
(`dispatch.pool`), which Step 4a's claim assigns: `/jig:do-item` followed by
the line `route: rules`, with nobody at the keyboard and nobody to answer while
it runs. Its prompt says so, and the launch details at its end name the item
as `Target item: <KEY>`, which is this pass's argument to the skill. It also
names the `jig dispatch result` commands that record how the pass ended and
the `jig dispatch report` command for its closing report. In such a pass:

- **The route reaches the implementer, not this session**: forward it as
  [claim-and-delegation.md](claim-and-delegation.md#agent-scouts-guidance-gates-and-route-derivation)
  says.
- **Every point that asks the user stops instead.** The Step 4b choice, an
  ambiguous requirement, a `hitl` clarification and the pre-push "cannot
  tell" branch each need a person. Carry out every step that does not
  depend on the answer (scouts, findings, the tracker comment a `hitl` item
  gets), then stop. Frame the decision as a `parked-decision/v1` record
  (the shape the prompt gives, with the
  [writing rules for text that asks a human to decide](../../decide/references/human-call-elaboration.md#writing-rules-for-text-that-asks-a-human-to-decide)),
  give each option the `next` the prompt describes (`pass`, `hold` or
  `person`, so an answer that holds the item or leaves its next step to a
  person holds it rather than starting another pass),
  write it to a file and record `failed --decision <file>` with the command
  the prompt names; when the command refuses the record, fix what it names
  and run it again, and when you cannot frame the decision record `failed`
  without it. Either way end the output with one line that starts
  `Question:` and states what the person must decide, with no secret or
  personal data in it. The dispatcher shows the decision as a need a
  person answers in a word; it does not start the item again until the
  person's answer releases it, or the item leaves the dispatch states and
  comes back. A later pass started on the answer is handed the option the
  person chose: carry it out as the decision states it, narrowed by their
  note and never wider.
- **A tracker's rate limit is a wait, not a question.** A tracker script
  that exits `5` (`RATE-LIMITED until <time>` on stderr) while the claim
  has not returned success stops the pass: record `waits` with the time it
  names, through the command the prompt names, and ask nothing. The
  dispatcher starts the item again after the reset. The exit does not say
  how far the claim got (nothing written, assigned, or moved to its working
  state), and the tracker refuses every request until the reset, so do not
  re-read the item or finish the transition by hand: the claim run again
  after the reset repeats every start check (sole assignee, holds,
  blockers, ancestry, `claim_from`) before it writes. An inherited claim
  that stopped after it assigned the item, or after it moved it, is refused
  by those checks on the re-run (the item is no longer unassigned, or no
  longer in `claim_from`): that refusal is a stop for a person, recorded as
  `failed`, because no step here finishes a partial claim. After a successful
  claim the item is this pass's: wait for the reset where the deadline
  allows, else record `failed` as for any other stop.
- **A named dependency can hold a single-item pickup.** After the claim,
  when the pickup must wait for a pull request in this repository to merge
  or an item on its configured tracker to close, use the dispatcher's
  `waits --until-merged <PR>` or `waits --until-closed <KEY>` result command
  from the prompt. Name the dependency in the closing report and give the
  line the next step. Quote GitHub item keys as in `--until-closed '#123'`.
  The dispatcher keeps the claim and resumes the
  pickup once the condition clears. It raises a need when the pull request
  closes unmerged. When a person must choose whether to wait for a pull
  request, name that option `Wait for #123 to merge` with the actual number
  so choosing it places the same conditional hold.
- **A claim the repository's start rules refused with an `"updatedAt"`**
  (exit `3`) is not a failure
  of the pass. Nothing was written: record it with the `--refused` command
  the prompt names, passing that `updatedAt` and the reason it printed. The
  dispatcher shows the item as held with that reason and does not launch it
  again until the item's `updatedAt` moves past it. A batch pass (the
  prompt names a fixed served batch) adds `--key <the refused issue>` beside
  its `--refused`, the `"issue"` and `"updatedAt"` from that claim's JSON,
  repeated for each member refused: only those members are held, and the
  rest of the batch is launched again without them. A refusal with no
  `updatedAt` (the item could not be read) records plain `failed`.
  A closing report is narrative only and never quiets a pickup.
- **Never pick on the person's behalf** to finish unattended: a question
  the pass cannot settle from the repository's rules is the person's.
- **The pass has a deadline** (`dispatch.pickup_deadline`, 3 hours by
  default), after which the wrapper stops it; its prompt states the value
  in force and its end time, as a backstop, not a budget: open the pull
  request and arm its drive as soon as the work allows, and record the
  result before anything long-running that follows.
- **The pass has no next turn.** A background task or agent still running
  when its turn ends is lost with it, so run every long step (the
  implementer, a reviewer, the gates) in the foreground and wait for it in
  the same turn, and bound every wait on another agent: one that stops
  without reporting is retried or replaced, or its failure is recorded, and
  is never waited on until the deadline. A review the skill requires is not
  discharged by an agent's silence: run it another way, or record that it
  did not happen. A Claude Code pass runs with background tasks off. Once the
  branch holds committed work, push it before a long validation step and
  after each later commit, so a deadline or an interrupted run strands
  less on the host. Where the repository's instructions require validation
  before every push, they win and the early push is skipped. Where the
  pre-push hook may run the full gates, the required validation runs first
  and the push follows it (the bound below says when); that early hook run
  would otherwise spend one of the validation's two runs before it. Each such push is the push step of
  [review-and-arm.md](review-and-arm.md): `commit-prefix.ts`
  first when `pull_requests.commit_prefix` is set, since a pushed commit is
  never reworded, and it runs under the deadline timeout below. A push the
  repository's pre-push hook refuses is no stop:
  go on with validation, fix what it found, and push after it, within the
  validation bound below. The pull
  request still opens only after validation and the pre-PR review.
- **Validation retries are bounded.** Bound validation retries, since each
  full run of the repository's gates costs a large share of this pass's
  deadline: run the full gate command at most twice for each validation
  the repository's plan and the skill's workflow require, each in the
  foreground and never in the background polled with sleeps; a pre-push
  hook that runs the full gates counts as a run, and a failed run counts
  too. A validation required before a commit or the pre-PR review runs and
  passes before it, and no pre-push hook run can satisfy it: a hook run
  before it counts as one of its two runs, and the full gate command
  itself still runs for it when the hook has spent one. Where the final
  push's hook will run the full gates, the pass makes no push before that
  validation, so no early hook run spends one of its two runs; the final
  push's pre-push hook runs after those validations, is never a substitute
  for one, and reserves one of that validation's two runs. The pass
  therefore runs the full gate command itself at most once for that
  validation before the final push, and a successful first full run
  leaves the final hook's run as its second. After a full run fails, fix
  what it named and rerun only the checks it named (the failing test
  files or the named gate); a second full run for that validation runs
  only once those pass and when a run remains that the final push's hook
  has not reserved, so a failed first direct run leaves no second run
  before the final push where that hook will run the full gates. When
  retrying stops for a validation (a check still fails after two fixes, a
  full run fails with no unreserved run left, or a second full run
  fails), push what is committed only where the repository does not
  require validation before every push and the pre-push hook will not run
  the full gates again; otherwise push nothing, since that push would
  launch another full run or break the repository's validation rule.
  Record failed, and give the closing report the cause gates-failed, its
  gate_failure only when the base commit and the failing check are both
  known, and a diagnosis of what failed and what it tried. When the final
  push's hook fails, fix what it named and rerun only the checks it named
  (the failing test files or the named gate): a fix that changes
  committed content runs the complete validation plan and every applicable
  `do_item.gates` approval on the repair before its commit, as the
  skill's commit step requires, then repeats the pre-PR review (a new
  validation with its own two runs) before another push, while a fix that
  changes nothing committed, an unrelated failure, or a second
  final-hook failure stops without pushing again, pushes nothing,
  records failed, and gives the closing report the cause gates-failed,
  its gate_failure only when the base commit and the failing check are
  both known, and a diagnosis of what failed and what it tried. The deadline stays a backstop, and this
  is where the pass wraps up: run every full run and targeted check under
  a timeout that ends before the deadline with time left to push and
  record the result, so a hung check cannot hold the pass until the
  wrapper stops it, and run every push whose pre-push hook may run the
  full gates — the early push, the stop path's push and the final push —
  under that same timeout ending before the deadline with time left to
  record the result, so a hung hook cannot hold the pass either; once two
  thirds of it have passed (the launch details give its length and end
  time), start no full run or targeted rerun that cannot finish before
  it, and start no such push that cannot finish before it; when the pull
  request cannot be opened in the time left, push under the rule above,
  record failed and say in the closing report what remains. A pass the
  wrapper stops at its deadline is recorded as timed-out in the
  dispatcher's per-pass usage, apart from one the host interrupted. For a
  fixed batch, the repository's validation plan on each member's staged
  work before its commit and once over the whole batch diff before the
  pull request are each a required validation of its own, never a retry:
  run each once and never drop the whole-batch validation to stay within
  this bound.
- **The host's test lock running out is a wait, not a question.** A push
  the pre-push hook refused only because its wait for the host's test lock
  ran out (the lock-wait timeout of the
  [pre-push hook failure protocol](review-and-arm.md#pre-push-hook-failure-protocol))
  is retried there after a bounded backoff while the pass has time left.
  When the retries do not get through and the pass cannot wait longer,
  with the claim made and the work committed, record
  `waits --reason test-lock` with the command the prompt names, and ask
  nothing. The dispatcher relaunches the pickup in the same tree once the
  host's validation capacity has room, to push (the hook runs again) and go
  on; after a few such waits in a row it hands the pickup to a repair
  session or a person instead. A batch's pass, whose prompt offers no such
  result, records `failed` as for any other stop. The hook is never bypassed
  to get through.
- **Push and record before the pass ends, whatever ends it.** Push the
  branch whenever it holds committed work, and record the pickup's result
  with one of the commands the prompt names. A pass that ends with its
  work only in its tree, or with no result recorded, leaves its item
  claimed and stalled; the dispatcher relaunches such a pickup at most
  once per head, in the same tree (`dispatch.stalled_relaunch`).
- **A failed pickup can be retried under its own claim.** When a headless
  single-item pickup records its claim and fails with a clean tree and no
  linked pull request, the dispatcher can retry it once in the same tree.
  If the relaunch prompt says it retries a failed pickup, make no second
  claim. Read the issue and carry out its work under the recorded claim.
  A second failure raises a need.
- **A relaunch finishes, it does not start.** A pass whose prompt says it
  finishes a stalled pickup runs in that pickup's tree under its claim:
  make no second claim and start no work the tree does not hold. Commit
  the tree's edits that belong to the item, push the branch, then go on
  from where the work stands (validation, the pre-PR review, the pull
  request and its drive) and record how it ended.
- **The process dispatcher starts a pickup's first drive.** When the arm
  script answers `owed`, record `done --pr <number>` and give the line the
  next step in the closing report. The dispatcher reads that handoff after
  the pickup ends and admits the first drive through its own account and
  launch checks.
- **A drive the pass cannot arm is handed off, not dropped.** When the arm
  script answers `spawn`, the pass cannot start the drive itself and
  first checks `drives.ts` for one on this pull request. With none, it
  records `done --pr <number>` as for an armed drive (the work is
  finished and the pull request is open), and its closing report says the
  drive is unarmed and carries the unstarted command and the arm
  script's reason. The dispatcher then drives the pull request only
  where `dispatch.adopt` is enabled or a person has put the `drive`
  label on it; the report names that person's next step.
- **Write the closing report last.** Record the result as soon as the
  pull request's drive is armed, or handed off as above, and go on; when the pass is done, write
  its closing report, a `closing-report/v1` record of the shape the prompt
  gives (what the run concluded, the next step and who takes it, the
  question and its framed decision when a person must decide, why it fell
  short when it did, and references as evidence, never contents), to a
  file, and record it with the `jig dispatch report` command the prompt
  names. When the command refuses the report, fix what it names and run it
  again; the last report it takes stands, and it never changes the result.

## Scripts reference

| Script | Purpose | Input | Output |
|--------|---------|-------|--------|
| `get_issue.ts` | Fetch an issue | Issue key | JSON with details and sub-issue analysis |
| `list_comments.ts` | Fetch an issue's comments; with `--verified`, the tracker port's write-verified comment facts (`trusted`, `unverifiedAuthority`, `authorRepositoryWriter`, `editedAt`, `url`, ...), which Step 5a reads an epic's verdict and waiver from | Issue key, optional `--verified` | JSON array of `{ body, createdAt, author, authorAssociation, trustedAuthor }`, or with `--verified` of the port's comment facts |
| `tracker.ts` | Tracker operations: `start` (queue existing items for the factory identity or a served person), `children`, `transition` (`--post-merge` for the post-merge rule), `comment`, `footprint` (read; write with `--input`), the configured `states` and `labels`, and the `post-merge` policy | `start` requires `--to <factory\|identity>`, accepts keys or `--stdin`, and supports `--no-wait`; other operations take an issue key and their documented arguments | Operation result; `start` prints per-item JSON results |
| `write-footprint.ts` | Record an item's predicted footprint: the pickup's, the footprint scout's, or `file-issue`'s from a diff | Issue key, `--source <pickup\|scout\|filing>`, `--paths <file>` or `--diff`, optional `--base <ref>` and `--dry-run` | JSON summary of the written record (the payload with `--dry-run`); exit `3` when no path was named, nothing written |
| `determine_type.ts` | Derive an issue's work type and its depth-table row | Issue JSON (path or `-`) | JSON `{ type, evidence, depth }` |
| `determine_agent.ts` | Route an issue to an agent and its scouts, and list its guidance and review gates | Issue JSON (path or `-`) | JSON with agent, scouts, guidance and gates |
| `determine_route.ts` | Derive the implementer's route: agent, complexity tier (from type, size and complex flags), effort, the runtime's model, and the reasons | Issue JSON (path or `-`) | JSON `{ agent, type, size, tier, effort, model, runtime_model, runtime_effort, runtime, declared, fields, reasons }` |
| `select_scout_finding.ts` | Pick the newest Scout Findings comment and judge freshness | Comments JSON (`--input` or stdin), `--git-head` or `--current-hash` | JSON decision (`reuse`/`rerun`/`run`) |
| `select_execution_issue.ts` | Read an epic's Execution Plan and list eligible sub-issues | Selection JSON (`--input` or stdin) | JSON `{ present, eligible, gates, mergeConflicts }` |
| `reconcile_parent_status.ts` | Decide a parent's status from its sub-issues | `ReconcileInput` JSON (`--input` or stdin) | JSON decision (`verdict`, `parentState`, `parentStateName`, `reason`) |
| `linked-pr.ts` | Read whether each item's linked pull request merged, for the roll-up under a shared review name (Step 5a) | One or more issue keys | JSON `{ "<KEY>": { pullRequest, pulls, reason } }`, `pullRequest` one of `merged`, `open`, `none`, `unreadable` |
| `pr-plan.ts` | Apply the pull-request policy: a branch name and the base to cut it from, or the plan for opening the current branch's PR | `branch --issue "<KEY>" --title <title> [--issue-json <file>]`, or `open [--issue "<KEY>"] [--issue-json <file>] [--stack-on <branch>] [--accept-oversize <reason>]` | Branch name and base, or the plan (text or `--json`); exit `3` when the policy refuses |
| `intent-chain.ts` | Write the Refocus intent-chain snapshot (Step 3.5); `--clear-session` removes this session's copy | `IntentChainInput` JSON (stdin or `--input`); nothing with `--clear-session` | Snapshot files and a JSON summary (`path`, `sessionPath`, `pickupId`, `chars`, `arm`, `truncated`, `pointerErrors`); with `--clear-session`, `{ sessionPath, removed }` |
| `<skill-dir>/../../shared/spec/resolve.ts` | Resolve the requirements, acceptance criteria, tasks and verification commands the issue carries or links (Step 1) | Issue JSON (`--input` or stdin), optional `--summary` | JSON `{ sources, requirements, acceptance, tasks, verification, unresolved }`, or with `--summary` as text: the counts, every requirement, criterion, task and verification command with its key and text, the sources and the unresolved references |
| `<skill-dir>/../../shared/worker-delegation.ts` | Decide whether read-only scouts run on the host's `scout` worker role (`admit`), and read a finished `jig worker run` into the answers to read and the briefs to run natively (`settle`) | `admit --role --dir [--model] [--briefs]`; `settle --role <role> [--model <resolved>] --manifest --exit --brief...` | JSON decision (`use`, `retry`, `code`, `reason`, `shell_timeout_ms`) or settlement (`outcome`, `retry`, `answers`, `native`); `retry` is always `false`, and refusals forbid retry and fall back natively; exit `2` on usage |
