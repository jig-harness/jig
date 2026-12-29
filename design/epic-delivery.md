# Epic delivery: design

**What problem this solves.** Today Jig knows how to plan an
[epic](../GLOSSARY.md) (`/jig:plan-epic`) and how to deliver each child issue
through the [line](../GLOSSARY.md) (`/jig:do-item`, `/jig:work-batch`,
`/jig:drive-pr`, `/jig:followup`, orchestrated deterministically by
`jig dispatch`), but nothing owns the epic itself from planning to verified
closure. Once an epic's children are running, a person who wants to see how the
whole epic is moving must stitch together the tracker, the
[execution plan](../GLOSSARY.md), the [dispatcher](../GLOSSARY.md)'s queue,
open pull requests, and parked needs by hand. The Hub's
[read-only Work view](#read-only-completion-in-the-hub) can show that a GitHub
epic's children are finished. A person can run `/jig:accept-epic` for the
fresh-context review that
[M9](../modules/M9-tasks-memory/README.md#an-epic-closes-on-an-accepted-verdict)
requires before closure. The planned acceptance trigger brings that review
to the person when work finishes. A line-steering coordinator
(`/jig:do-epic`, backed by a read-only `jig ask --epic <KEY>` view) would
help a person manage the epic from planning through acceptance closure.

This is the design of [plan.md](plan.md) item 61. The `plugin/dispatch/` paths
below describe the former integration. Existing pieces it builds on:

- the verdict and waiver reader in `plugin/shared/epic-closure.ts`
  (`epicChildCensus`, `newestEpicVerdict`, `hasEpicWaiver`), repository
  write-permission checks in `plugin/shared/trusted-authors.ts`, and the
  registered tracker markers `epic-acceptance-verdict`, `epic-sweep`, and
  `epic-waiver` in `plugin/shared/records/registry-forge.ts`,
  [RECORDS.md](../plugin/RECORDS.md), and
  [comment-markers.md](../plugin/protocol/comment-markers.md);
- the parent-status decision script
  `packages/harness/src/skills/do-item/reconcile_parent_status.ts` and the on-demand
  closure sweep `packages/harness/src/skills/do-item/epic-sweep.ts` with its plan and
  tracker libraries (`plugin/shared/pickup/epic-sweep-plan.ts`,
  `packages/harness/src/skills/do-item/lib/epic-sweep-tracker.ts`);
- the epic planner at `plugin/skills/plan-epic/`
  ([epic-planner.md](epic-planner.md), plan item 56);
- the served-pickup walk in `plugin/dispatch/lib/sources/served.ts`,
  `plugin/dispatch/lib/sources/served-walk-inputs.ts`,
  `plugin/dispatch/lib/sources/served-reads.ts`, and
  `plugin/dispatch/lib/sources/epic-plan-needs.ts`;
- `jig ask` (`plugin/ask/command.ts`, `plugin/ask/cli.ts`,
  `plugin/ask/lib/waiting.ts`, `plugin/ask/lib/pickup.ts`,
  `plugin/ask/lib/local.ts`), `plugin/shared/acts.ts`,
  `plugin/dispatch/lib/dashboard-acts.ts`, `plugin/dispatch/lib/line-store.ts`,
  and the dispatcher's `LineSnapshot` — the newest tick's persisted snapshot of
  active sessions, queued items, waiting needs, ready-to-merge pull requests,
  and account slots (`plugin/dispatch/lib/dashboard-contract.ts`);
- the host-local [orchestration notebook](../GLOSSARY.md) in
  `packages/harness/src/skills/orchestrate/notebook.ts` and mechanical recovery under
  a [standing grant](../GLOSSARY.md) in
  `plugin/skills/operator/SKILL.md#under-a-standing-grant`.

## How it works

### Architecture: deterministic line below, acceptance and steering above

The practice rests on a strict separation between deterministic scheduling and
reasoned judgment
([MECHANISMS.md](../plugin/MECHANISMS.md#the-two-kinds-of-part)):

- **`jig dispatch` keeps every execution-line mechanism.** Child admission and
  parallelism
  ([ADR-0024](../docs/adr/ADR-0024-epic-children-are-admitted-in-parallel.md)),
  overlap-aware ordering, auto-batching into `/jig:work-batch`, pull-request
  monitoring and re-drives, follow-up launches, and opt-in
  [delegated merge](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
  stay inside the deterministic [tick](../GLOSSARY.md). Nothing in this design
  duplicates or bypasses them.
- **`/jig:accept-epic` owns the reasoned acceptance verdict.** Given an epic, a
  fresh session inspects the epic's designed scope against merged repository
  state and records a sourced report ending with the existing verdict marker.
  It never closes the epic or files sub-issues on its own.
- **`/jig:do-epic` owns human-in-the-loop epic steering.** It coordinates one
  epic from planning through acceptance closure using the same non-coding,
  notebook-backed pattern as `/jig:orchestrate`: it never spawns raw worker
  sessions, never edits repository files, never commits or merges, and never
  bypasses `jig dispatch`.

#### Dispatcher-host first, with clean local degradation

Every piece works first on a host running `jig dispatch`, and degrades cleanly
where no dispatcher runs:

| Capability | On a dispatcher host | Without a dispatcher |
| --- | --- | --- |
| Child execution | `jig dispatch` admits ready children in parallel (`tracker.ts start <epic>` or served assignment), batches eligible small items, monitors drives, and launches follow-ups | `/jig:do-epic` reads ready children through `select_execution_issue.ts` and batch candidates through `packages/harness/src/skills/work-batch/candidates.ts "<EPIC>"`, guides local single-child `/jig:do-item` or `/jig:work-batch` runs, hands merges to the person, runs `/jig:followup`, and points to `jig dispatch` for parallel unattended execution |
| Epic state view | `jig ask --epic <KEY>` joins live tracker state with the local `LineSnapshot` (sessions, queue, needs, ready-to-merge, idle slots) | `jig ask --epic <KEY>` returns the live tracker, execution-plan, and acceptance-verdict state with `dispatcher: { available: false, reason }` and an explicit `unread` note explaining that no local line snapshot exists |
| Acceptance trigger | The owner host's dispatcher tick detects finished-but-open and tail-only epics and launches a fresh headless `/jig:accept-epic` pass (or raises a need if the stage is off) | `reconcile_parent_status.ts` and `/jig:followup` direct the person (or `/jig:do-epic`) to run `/jig:accept-epic <KEY>` once children settle |
| Closure | Available now: a person closes on an accepting verdict through `epic-sweep.ts` (`--close-accepted` for a clean `ACCEPT`, `--settle-followups` for an `ACCEPT-WITH-FOLLOWUPS`). Planned for Wave 1: a framed need — a dispatcher wait card carrying structured options a person answers in one command or click — hands them that closure, also through `/jig:do-epic`. Post-credential-isolation opt-in: deterministic tick auto-close on clean `ACCEPT` once pass credentials are isolated or closure reads an attested human confirmation a pass cannot create | Person confirms closure of an accepting verdict via `epic-sweep.ts`, and via `/jig:do-epic` once it is built |

### Trust, watermarks, and tamper-evident comment reads

#### Write-permission verification across trackers

On GitHub, `plugin/shared/tracker/github/tracker.ts`
derives `CommentFact.trusted` from `authorAssociation` (`OWNER`, `MEMBER`,
`COLLABORATOR`), which can include organization members or collaborators with
read-only repository access. Every read that consumes an
[acceptance verdict](../GLOSSARY.md), `epic-acceptance-meta`,
[waiver](../GLOSSARY.md), acceptance claim, explicit re-run request, or sweep
reply enforces the repository-writer rule:

- **GitHub:** verify repository write permission for each candidate author
  through `plugin/shared/trusted-authors.ts` (reusing cached answers from
  `plugin/shared/permission-cache.ts`). If permission cannot be verified
  (`unverifiedAuthority`), fail closed: treat the comment as carrying no
  authority and do not close, waive, or suppress a need from it. For a
  verdict comment, failing closed means blocking: an unverifiable author
  makes the newest verdict
  [invalid](#fail-closed-editedat-handling-in-pluginsharedepic-closurets),
  while a verified non-writer's comment is skipped. The reader's own comment
  is measured like any other author's, since authorship is not permission: a
  read-only credential's own verdict, waiver or sweep reply carries no
  authority, while every kind's read-back still counts the reader's own
  credential. A GitHub App bot's permission cannot be read at all — the
  collaborators endpoint refuses every app bot login — so it is unreadable,
  never a verified non-writer a verdict reader would skip, whichever
  credential reads the comment. The adapter reads back its own app bot
  token's writes without a lookup, marked as its own read-back: that
  authorizes the waiver it posted (whose linked reply the sweep verifies
  separately) and never a person's verdict, which authorship does not
  supply. An own comment whose author GitHub names no login for is read
  back the same way, and an author it names no login for fails closed as
  unreadable rather than skipping.
- **Linear and Jira:** require verified non-guest team/project write
  membership, failing closed whenever author membership cannot be established.

#### Deterministic watermark without `updatedAt`

A **watermark** is a deterministic digest that binds an acceptance verdict to
the exact epic scope and child state it evaluated, so the dispatcher knows
whether new work landed after a verdict without re-triggering on harmless
activity. Child `updatedAt` timestamps are never part of the watermark:
`IssueSummary` does not carry `updatedAt`, and posting a comment on an already
closed child mutates `updatedAt` without changing delivered scope.

`childWatermark` is computed as a SHA-256 hash over the canonical JSON array of
every child sorted by normalized key, where each entry carries:

```json
{
  "key": "#43",
  "stateType": "completed",
  "disposition": "completed",
  "terminalRef": "completed:2026-12-12T22:15:00.000Z"
}
```

- `stateType` is the tracker's canonical state category (`completed`,
  `canceled`, `duplicate`, `started`, `unstarted`, `backlog`, `triage`).
- `disposition` is `epicChildDisposition`'s classification (`completed`,
  `abandoned`, `person-check`, `extractable-tail`, `incomplete`).
- `terminalRef` pairs the terminal category with the child's immutable
  completion/close timestamp, fetched in batch via `issuesByKeys` /
  `poolIssues`. This item extends the tracker port, its batch queries, and each
  tracker adapter to expose that immutable transition generation. An adapter
  whose tracker cannot provide it reports the capability unavailable; the
  acceptance reader then fails closed for terminal children rather than
  substituting a state name that cannot distinguish a reopen-and-reclose cycle.
  Adding a child, removing a child, reopening a closed child, re-closing a
  reopened child, or changing a tail's disposition changes `childWatermark`;
  commenting on a closed child leaves it unchanged.

`epicDescHash` is the SHA-256 hash of the epic's normalized description (line
endings normalized, trailing whitespace trimmed), so edits to the epic's goal
or acceptance criteria invalidate prior verdicts.

#### Fail-closed `editedAt` handling in `plugin/shared/epic-closure.ts`

`newestEpicVerdict` and the new `newestEpicAcceptance` reader in
`plugin/shared/epic-closure.ts` handle `CommentFact.editedAt` fail-closed,
matching `commentTimes` in
`packages/harness/src/skills/do-item/lib/epic-sweep-tracker.ts`:

- A verdict comment with an unreadable timestamp or with `editedAt < createdAt`
  is rejected as invalid (never silently accepted).
- An unreadable timestamp orders that comment after every readable one, so
  the invalid verdict stays newest and no later verdict supersedes it: the
  permanent-block case, where the epic stays `invalid` and cannot close until
  the tracker returns a readable timestamp.
- A verdict comment's effective ordering time is `editedAt ?? createdAt`. Any
  comment carrying `epic-acceptance-meta` whose tracker-owned `editedAt` is
  present is rejected as tampered/stale; the envelope's `at` is descriptive
  only and never supplies an edit boundary. An in-place edit therefore cannot
  backdate or silently rewrite a recorded verdict.
- An edit that removes a comment's last-line verdict marker, or appends a
  line after it, leaves the comment a verdict still: the paired
  `epic-acceptance-meta` envelope remains, or the marker itself survives
  off the last line. It stays in the ordering as invalid rather than
  disappearing and letting an older `ACCEPT` become the newest verdict.
  An appended verdict marker displaces the one the comment carried, so a
  comment that still ends in a marker while carrying another stays invalid
  too, rather than letting the appended marker win.
- An edit that removes a metadata-backed verdict's `epic-acceptance-meta`
  envelope and replaces its last-line marker with an accepting one would
  otherwise read as a legacy acceptance. Only an unedited comment can
  accept without an envelope, so that comment stays invalid: removing the
  envelope cannot demote a recorded verdict to the legacy path. An edit to a
  legacy rejection still reads as a rejection, which blocks either way.
- **An invalid newer verdict blocks every older one.** The readers order every
  comment carrying the verdict marker, then take the newest. When that newest
  comment is invalid (edited, an unreadable or inconsistent timestamp, a
  missing or malformed `epic-acceptance-meta`, or an author whose write
  permission cannot be verified, including a transient permission-lookup
  failure), the reader returns `invalid` rather than skipping it to an older
  verdict. Otherwise an `ACCEPT` followed by a `REJECT` that is later edited
  would let the old `ACCEPT` close the epic.
  `invalid` counts as no usable verdict everywhere: `epic-sweep.ts`,
  `reconcile_parent_status.ts`, and the `epic-close` tick refuse closure, and the
  dispatcher treats the epic as having no verdict, so a fresh acceptance
  pass posts a newer verdict that supersedes an invalid one with a readable
  timestamp. Only a comment
  whose author is verified to lack write permission carries no authority
  and is skipped, so a reader without write access cannot stall an epic. A
  transient permission-lookup failure instead remains `invalid` and defers
  closure: the dispatcher gives the acceptance pass its bounded retry, then
  raises `epic-acceptance-needed` rather than retrying indefinitely.

### The acceptance stage: `/jig:accept-epic`

`/jig:accept-epic <epic>` is a standalone skill under
`plugin/skills/accept-epic/` with a deterministic helper script
(`packages/harness/src/skills/accept-epic/accept-epic.ts`) and fresh-context review
instructions (`SKILL.md`). Its canonical name is `/jig:accept-epic`, matching
the verb-first naming of `/jig:plan-epic`, `/jig:do-epic`, and `/jig:do-item`.

#### Split between script and session

| Deterministic (`accept-epic.ts`) | Reasoned (`/jig:accept-epic` session) |
| --- | --- |
| Fetch the epic, every child (paged to completion, failing closed on truncation), relations (including `related` links and recorded scope-move comments), and comments through the tracker port (`ADR-0021`) | Read the epic's goal and acceptance criteria ([ADR-0031](../docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)) and any approved scope moves |
| Compute the child census (`epicChildCensus`, `epicChildDisposition`), `childWatermark`, `epicDescHash`, and current default-branch commit (`HEAD` of fetched `remote/base`) | Inspect merged pull requests, landed code, tests, and documentation on the default branch against each acceptance criterion, citing file paths, commits, or pull-request numbers |
| Deterministically extract explicit `design/plan.md` / `ROADMAP.md` item references from the epic description (or configured status-page rules) and check whether those headings still exist on the fetched integration branch, reusing `containsEntry` from `epic-sweep-plan.ts` | Distinguish missing designed-scope deliverables (blocking) from follow-up polish or person-only checks ([ADR-0025](../docs/adr/ADR-0025-deferred-findings-stay-outside-epic-scope.md)) |
| Check whether the epic carries `issue_tracker.labels.manualOps` or an unparsed `Operator Checklist` | Render the sourced acceptance report and choose the verdict (`ACCEPT`, `ACCEPT-WITH-FOLLOWUPS`, or `REJECT`) |
| Format and post the comment with the `epic-acceptance-meta` envelope followed by the exact last-line verdict marker, refusing malformed inputs and never closing the epic | On `REJECT`, propose concrete gap sub-issues (title, scope, unmet criterion, evidence) as structured options for human approval; never file them unapproved |

#### Verdict markers and metadata envelope

The posted comment preserves the existing last-line grammar read by
`plugin/shared/epic-closure.ts` (`newestEpicVerdict`) and fleet health so no
existing reader breaks:

```markdown
<!-- jig-epic-acceptance
{"kind":"epic-acceptance-meta","v":1,"key":"#42","writer":{"login":"example-login","host":"sha256:0123456789abcdef"},"at":"2026-12-13T00:00:00.000Z","verdict":"ACCEPT","epicDescHash":"sha256:...","baseHead":"0123456...","childWatermark":"sha256:...","children":{"completed":["#43","#44"],"abandoned":[],"open":[],"personTails":[],"ordinaryTails":[]},"statusEntries":{"plan":{"path":"design/plan.md","heading":"61. Epic delivery","present":false},"roadmap":{"path":"ROADMAP.md","heading":"61. Epic delivery","present":false}},"manualOps":false}
-->
<!-- epic-acceptance-verdict: ACCEPT -->
```

The new `epic-acceptance-meta` kind is registered in
`plugin/shared/records/registry-forge.ts` (and documented in
[RECORDS.md](../plugin/RECORDS.md) and generated
[comment-markers.md](../plugin/protocol/comment-markers.md)) using the standard
[record envelope](../GLOSSARY.md). Keeping `<!-- epic-acceptance-verdict: … -->`
on the exact final line keeps `newestEpicVerdict` compatible; readers needing
staleness or closure verification read the paired `epic-acceptance-meta`
envelope from the same write-verified comment and fail closed when it is absent,
edited, or malformed.

The bar is the epic's [main promise](../GLOSSARY.md#main-promise)
([ADR-0031's amendment](../docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md#2026-12-25--acceptance-rejects-only-a-broken-main-promise-v11)):

- **`ACCEPT`**: every designed-scope criterion is met with evidence on the
  integration branch, no ordinary child remains open, no extractable tail or
  follow-up remains, and plan/roadmap removal is verified (or not applicable).
- **`ACCEPT-WITH-FOLLOWUPS`**: the main promise works, or is built and not yet
  proven, and anything else remains: a serious defect (its own high-priority
  bug outside the epic), smaller gaps and missing proof (bundled follow-ups),
  open children, tails or plan/roadmap cleanup.
- **`REJECT`**: the main promise is unbuilt, unmerged or broken. The report
  cites the evidence and lists proposed gap sub-issues.

Every report names each unmet or unproven criterion, whatever the verdict.

### Closure authority, trust boundary, and rejection flow

#### Shared-credential trust boundary and Wave 1 human closure

As [MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)
records as an accepted risk of the
[pass trust boundary](../GLOSSARY.md#pass-trust-boundary), an unattended pass running under a person's shared
login posts comments under that same credential. On a shared-login host, no
script reading a tracker comment can mechanically separate a headless
`/jig:accept-epic` pass from the person whose login it shares.

Because of that boundary:

- **`/jig:accept-epic` never closes the epic**, never moves a child, and never
  files an issue.
- **Wave 1 ships operator-mediated closure only, on an accepting verdict.** On every host in Wave 1, a verified `ACCEPT` verdict surfaces one
  framed need (`cause: "epic-acceptance-ready"`) naming the verdict, its report
  link, and deterministic plan/roadmap status; a person initiates closure
  through `/jig:do-epic` or `epic-sweep.ts --close-accepted`. A verified
  `ACCEPT-WITH-FOLLOWUPS` surfaces one framed need
  (`cause: "epic-acceptance-followups"`) naming the children to move out and the
  plan/roadmap entries still present, and one confirmation
  [settles and closes it](#closing-an-accept-with-followups-epic). This is a process control,
  not a cryptographic human boundary: under a shared login a headless pass can
  forge the same comment, so no Wave 1 script may treat that comment as proof
  of personhood or trigger automatic closure from it.
- **Opt-in deterministic `epic-close` is gated on pass credential isolation.**
  Under a shared login, a pass's comments cannot be separated from a person's
  (an accepted risk in
  [MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)).
  Once a headless acceptance pass uses a distinct credential that cannot forge
  a person's sign-off, or closure reads an attested human confirmation a pass
  cannot create, a repository and owner
  host may opt in (`dispatch.epic_closure: auto-on-accept` on the default
  branch, default `human`, plus `epic-close` in the host's
  `repositories[].stages`) to let the deterministic tick close an epic on a
  clean `ACCEPT` verdict. Before issuing `tracker.transition(key, "done")`, the
  tick re-reads the tracker and fetched integration branch itself and requires:
  - zero open children (`children.length > 0`, every child `completed` or
    `abandoned`);
  - zero extractable tails (`personTails` and `ordinaryTails` both empty);
  - no `issue_tracker.labels.manualOps` label on the epic and no open operator
    checklist;
  - **deterministic plan/roadmap removal proof** on the fetched integration
    branch: the tick derives the expected `design/plan.md` / `ROADMAP.md`
    headings deterministically from an explicit plan-item number or link on the
    epic (or configured status-page mapping) and confirms each heading absent
    via `git ls-tree` / `containsEntry`, never trusting a pass-supplied
    `planRemoved: true` flag or an omitted heading list (an epic that mentions
    plan/roadmap files without a deterministically parseable heading fails
    closed and falls back to human confirmation);
  - the newest verdict is a valid, write-verified, unedited `ACCEPT` (never
    `ACCEPT-WITH-FOLLOWUPS`, never superseded by `REJECT`, and never behind an
    invalid newer verdict), with a valid
    `epic-acceptance-meta` matching the tick's fresh `epicDescHash` and
    `childWatermark`;
  - no active person hold on the epic (`pickup_holds` or `hold` label).

  Even with credential isolation or attested confirmation, the tick closes only a clean `ACCEPT`: an
  `ACCEPT-WITH-FOLLOWUPS` always goes through the human-confirmed
  [settlement](#closing-an-accept-with-followups-epic).

#### Verdict-backed closure contract (`epic-sweep.ts --close-accepted`)

To bridge `/jig:accept-epic` cleanly into `epic-sweep.ts` without requiring a
synthetic `<!-- jig:epic-sweep <hash> -->` proposal comment after an acceptance
review already ran, `packages/harness/src/skills/do-item/epic-sweep.ts` gains a
verdict-backed mode alongside its existing `--propose` / `--accept` waiver
sweep:

```bash
bun epic-sweep.ts --close-accepted --epic "<KEY>" --input "<scope.json>" --reply "<comment-url>"
```

- `--close-accepted` closes only a clean `ACCEPT`. It reads the epic fresh
  through `epic-sweep-tracker.ts`, requires the newest verdict to be a valid
  `ACCEPT` (refusing `REJECT`, `ACCEPT-WITH-FOLLOWUPS`, and an
  [invalid newest verdict](#fail-closed-editedat-handling-in-pluginsharedepic-closurets))
  whose `epic-acceptance-meta` matches the current `epicDescHash` and
  `childWatermark` and records no open children and no tails, verifies that
  `<comment-url>` is an operator confirmation bound to the exact scope-input
  digest, epic, and verdict comment URL, re-checks that no child is open and
  that the epic carries no `manual-ops` label or open operator checklist,
  verifies plan/roadmap removal on the fetched integration branch, then
  transitions the epic to `done`. It extracts no tails and records no operator
  steps: a clean `ACCEPT` has none left. The shared-login confirmation remains
  process evidence only (an accepted risk in
  [MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions));
  a separate pass credential or attested proof is required before it can be
  treated as a human attestation.
- The existing `--propose` / `--accept` sweep (`<!-- jig:epic-waiver -->`)
  stays intact for multi-epic human waivers when nobody ran an acceptance
  review; a waiver never overrides a `REJECT` verdict or an invalid newest
  verdict, which may hide one.

#### Closing an `ACCEPT-WITH-FOLLOWUPS` epic

An `ACCEPT-WITH-FOLLOWUPS` epic closes in three steps on one confirmation,
each re-checked from fresh reads:

1. **File what the person approved.** The proposed bugs and bundled
   follow-ups are filed outside the epic, `related` to it, and named in the
   scope input's `remainder`; the ones turned down are named in `declined`,
   and the sweep refuses a proposal in neither. `--close-accepted` refuses the
   same on an older clean `ACCEPT` whose report proposes work.
2. **Settle.** `epic-sweep.ts --settle-followups --epic "<KEY>"
   --input "<scope.json>" --reply "<comment-url>"` requires the newest verdict
   to be a valid `ACCEPT-WITH-FOLLOWUPS` matching the current `epicDescHash`
   and `childWatermark`, and `<comment-url>` to be an operator confirmation
   bound to the scope-input digest, epic, its title, labels and open state, verdict comment URL, the lists of
   tails and open children to move, operator-step list and the standing list
   that receives them. It then moves
   those children (person checks to the standing
   `issue_tracker.person_checks` list; ordinary tails and open ordinary
   children out of the epic, linked to it by a `related` relation, with work
   already started keeping its state) and records the bound operator steps
   idempotently, the way the existing `--accept` sweep does. The verdict and
   the confirmation are checked again before each write to a child, and the
   same `--reply` finishes an interrupted run when every child already outside
   the epic stands as the confirmation leaves it.
3. **Close.** The same run reads the epic again and closes it when the verdict
   and the confirmation still stand, the epic itself is unchanged and the
   children left are exactly the reviewed ones that did not move. Any other change leaves the epic open for a fresh acceptance
   pass. A plan/roadmap entry still present does not block: the closing
   comment names it for a pull request to remove. The epic is read once more
   after that comment. The tracker has no lock, so a change between the last
   read of each thing and the close is not seen, and two runs at once can
   write twice.

#### Rejection flow and explicit re-run requests

- **On `REJECT`:** `assertAuthorized`
  (`packages/harness/src/skills/do-item/lib/epic-sweep-tracker.ts`) and the
  dispatcher both refuse closure. The tick raises a framed need
  (`cause: "epic-acceptance-rejected"`, class `reopen-or-waive`) citing the
  report link, each unmet criterion, and concrete next acts:
  1. approve filing the proposed gap sub-issues via `/jig:do-epic <KEY>` (or
     `/jig:file-issue` followed by `/jig:plan-epic <KEY>` — neither the
     dispatcher nor `/jig:accept-epic` files sub-issues on its own, honoring
     [ADR-0031](../docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md));
  2. revise the epic's acceptance criteria (which changes `epicDescHash` and
     re-enables automatic acceptance on the next tick); or
  3. request an explicit re-run when external evidence changed without a new
     child closing.
- **Explicit re-run command:** A person triggers a fresh `/jig:accept-epic`
  pass explicitly through `jig send`:

  ```bash
  jig send pickup@<owner>/<name> <EPIC> accept --dry-run
  ```

  When confirmed, `jig send` posts a registered tracker marker
  `epic-accept-request` (registered in `registry-forge.ts`) bound to the epic's
  current `childWatermark` and `epicDescHash`. On the next tick, the owner host
  verifies the requester's repository write permission and launches one
  `epic-accept` pass even if a `REJECT`, `ACCEPT`, or prior verdict already
  exists for that watermark. When a request counts as consumed follows the
  [request consumption rule](#outbound-budget-adr-0021-and-owner-host-multi-host-deduplication)
  of the `epic-accept-claim` lifecycle. Without a newer unconsumed request,
  the dispatcher never re-runs after a verdict until `childWatermark` or
  `epicDescHash` moves.

### Parent-status reconciliation (`reconcile_parent_status.ts`)

`packages/harness/src/skills/do-item/reconcile_parent_status.ts` enforces the M9
closure invariant consistently for epics:

- Update every `/epic-acceptance-review` reference in
  `reconcile_parent_status.ts` and
  `tools/packages/harness/resolve-review-comments/severity-mapping.test.ts` to
  `/jig:accept-epic`.
- Add an optional `acceptance?: { verdict: "ACCEPT" | "ACCEPT-WITH-FOLLOWUPS" | "REJECT" | "invalid" | null; waived: boolean }`
  field to `ReconcileInput` (populated in `lib/reconcile-answers.ts` when
  verified comments are supplied; `"invalid"` is an
  [invalid newest verdict](#fail-closed-editedat-handling-in-pluginsharedepic-closurets),
  `null` no verdict at all).
- When `parentIsEpic !== false` and `remaining.length === 0`:
  - **Only a clean `ACCEPT` verdict or a recorded human waiver of an epic no
    acceptance review judged (`waived: true` with `verdict === null`)** allows
    `set_status` via `allDoneOutcome(...)`
    (still respecting `parentHasManualOps` and `do_item.post_merge_state`).
  - **`ACCEPT-WITH-FOLLOWUPS` never returns `set_status: done`.** Because
    what is left must be recorded first, it returns
    `"followups_required"` directing the caller to
    [settle and close](#closing-an-accept-with-followups-epic) through
    `epic-sweep.ts --settle-followups`.
  - When `acceptance` is absent, `verdict === null && !waived`,
    `verdict === "invalid"` (waived or not, since the invalid comment may hide
    a `REJECT`), or `verdict === "REJECT"`, it returns
    `"acceptance_required"` with
    `parentState: null` and a reason directing the caller to `/jig:accept-epic`:
    it cites the rejecting verdict when present, otherwise the invalid newest
    verdict that prevents an older verdict from being trusted.
- Route `/jig:do-item` Step 5a (`plugin/skills/do-item/SKILL.md` and
  `plugin/skills/do-item/references/epics-and-subissues.md`) so `ACCEPT`
  closures go through `epic-sweep.ts --close-accepted` (matching
  `/jig:followup`) rather than direct `tracker.ts transition <EPIC> done` on
  shared-login hosts.
- Ordinary non-epic parents (`parentIsEpic === false`) keep their existing
  `set_status` behavior unchanged.

### Read-only completion in the Hub

Work details shows **Epic work is complete** for an open GitHub epic once the
Hub has read at least one child and every child is closed or can be handed off
under the repository's tracker policy. The policy supplies the epic label or
native type, the extractable-tail labels, and the distinct operator-check
state when GitHub workflow states are labels. A viewer needs access to every
child's repository to see this statement.

The governed issue read verifies each page and checks the children's state
through their own repositories' readers. A missing child, a moved parent,
a truncated page walk or a spent budget leaves completion unconfirmed. The
Hub compares child counts on its existing open-issue listing and re-reads the
children after a change to the epic, a child, or the policy file. Unchanged listings reuse
conclusive readings and retry unread pages after a bounded wait. A delivery
from a known child withdraws the previous result immediately. Before saving
completion, the Hub checks for newer evidence on every child, including
children discovered during the read.

Acceptance scheduling, re-review requests and Inbox verdicts wait until the
Hub can verify the acting machine holds the repository owner's current lease.
An epic is never offered as a pickup, even with the pickup label: its
sub-issues are the pickups. The Hub reads it by the repository's
`issue_tracker.labels` on the managed base: the `epic` label or a native type
named in `epic_types`. The same holds an issue that carries the `hitl` label or
one of its `hitl:<facet>` labels (a person does it) or the `manual_ops` label (a
step outside the code). Each such issue waits as `not-for-pickup` with the label
that marks it, and the queue says why. An offer already out is claimed only
while the issue's evidence is unchanged, so a mark, a hold or a blocker added
after the offer stops the start. An issue that waits for its epic's execution
plan, and a plan's conflict order, are not read by the Hub yet.

### Dispatcher trigger for finished-but-open and tail-only epics

#### Full visibility across open, active, and parked epics

In `plugin/dispatch/lib/sources/served.ts`,
`plugin/dispatch/lib/sources/served-walk-inputs.ts`, and
`plugin/dispatch/lib/sources/served-reads.ts`:

- **Include open, `in_progress`, `in_review`, and `ops_pending` epics.**
  `workingStates()` excludes `in_review` and `ops_pending`, so `view.progress()`
  alone misses epics parked there (for example, capped by
  `do_item.post_merge_state`). Finished-epic detection reads epic roots across
  all non-closed states (`triage`, `backlog`, `todo`, `blocked`, `in_progress`,
  `in_review`, `ops_pending`): from `view.all()` where a native dispatch source
  exists, and by including `in_review` / `ops_pending` epic roots in the served
  queue read otherwise.
- **Exclude epics from `got.claimed`.** `readPerson` in `served.ts` filters
  `isEpicPickup(item)` out of `got.claimed`, ensuring an `in_progress` epic
  assigned to the factory or a served identity never triggers a spurious
  `stalled` pickup alarm when its children run or finish.
- **Detect finished-but-open and tail-only epics fail-closed.**
  - An open, non-closed epic with `isEpicPickup(issue) && issue.hasChildren === true && !issue.hasOpenChildren`
    and `issue.truncated.length === 0` enters `ServedReading.finishedEpics`
    instead of falling into `EPIC_PICKUP_REASON`.
  - During `enqueueChildren`, when an epic still has `hasOpenChildren === true`,
    it enters `ServedReading.finishedEpics` (marked `tailOnly: true`) **only**
    when `unread.length === 0` (every child read completely with zero errors or
    truncation) and every open child classifies as `person-check` or
    `extractable-tail` under `epicChildDisposition`. Any unread or truncated
    child fails closed and leaves the epic out of `finishedEpics`.
- **Handle GitHub's 100-sub-issue `onePage` limit.** In
  `plugin/shared/tracker/github/reports.ts` and
  `plugin/shared/tracker/github/dispatch-source.ts`,
  replace the hard `onePage(raw.subIssues)` throw with a bounded sub-issue read
  (checking `subIssuesSummary` / paginated sub-issue count up to a fixed page
  cap) and isolate any unreadable single epic into a per-epic unplaced/failed
  row so one oversized epic never aborts the whole served queue read.

#### Outbound budget (`ADR-0021`) and owner-host multi-host deduplication

- **Cached inspection and per-tick cap (`ADR-0021`).** Finished-epic comment
  and child-watermark reads are cached in `view.itemFact`
  (`plugin/dispatch/lib/sources/served-reads.ts`) keyed to the epic's
  metadata/membership epoch and the revisions of every child fact used by the
  derived watermark. A changed child invalidates the epic-derived fact even
  when the parent itself is unchanged, while steady ticks with unchanged
  dependencies issue zero extra tracker calls. Newly changed finished epics are
  inspected under a per-tick cap (at most 5 per tick; the rest wait for the next
  tick). On
  `TrackerRateLimited` or `OutboundError`, the tick records the unread epic in
  `failedReads` / `unplaced`, launches nothing, and raises no false need.
- **Owner-host restriction and shared tracker claim lifecycle.** Because launch
  records are host-local (`plugin/MECHANISMS.md`), only the repository's
  **owner host** plans or launches `epic-accept` passes (the same owner-host
  boundary used for steward passes and stale follow-up releases). Before
  starting the headless pass, the tick posts a shared tracker claim comment
  (`epic-accept-claim`, registered in `plugin/shared/records/registry-forge.ts`,
  carrying the epic's `childWatermark`, `epicDescHash`, host digest, launch
  record id, lease expiry, and the URL of the `epic-accept-request` it
  consumes, if any) and reads it back; of concurrent active
  write-verified claims for the same watermark, the earliest comment wins and
  any later claimant stands down. Following the same settlement model as
  `plugin/dispatch/lib/followup-marker.ts` and
  `plugin/dispatch/lib/shared-launches.ts`:
  - **Exit settlement:** when the pass finishes, the owner host writes the end
    outcome (`ended` or `died`) onto its `epic-accept-claim` comment at exit,
    with the owner host's next tick reconciling any unsettled own claim whose
    launch record has already ended or disappeared.
  - **Crash expiry:** an open `epic-accept-claim` with no recorded end expires
    after a bounded lease window (the pass deadline plus a grace margin), so a
    crashed host cannot permanently wedge the watermark.
  - **Re-run supersession:** every newest unconsumed write-verified
    `epic-accept-request` for the same watermark supersedes a prior verdict.
    A request posted during an active, unexpired claim waits for that claim to
    settle or expire, then opens a fresh claim window rather than being lost.
  - **Request consumption is recorded before launch.** The winning claim
    names the request it consumes in the claim comment itself, posted and
    read back before the pass starts, so no crash between launching and
    recording can leave a request that already launched a pass looking
    unconsumed. A request counts as consumed once the winning claim naming it
    settles `ended` or a verdict newer than that claim exists. A claim that
    settles `died`, or expires, with no newer verdict releases its request,
    and the next tick opens a fresh claim for it, because the pass it named
    may never have started. A request released once is consumed by its next
    winning claim whatever that claim's outcome. A losing claim that stood
    down consumes nothing.
  - **A launch that posts no verdict is retried once.** The same release
    applies without a request: for one `childWatermark`, `epicDescHash`, and
    request (or none), a winning claim that settles `died` or expires with no
    newer verdict is followed by one fresh claim. After a claim that settles
    `ended` with no newer verdict, or a second claim with none, the tick
    plans no launch for that combination and raises `epic-acceptance-needed`
    instead, so a pass that keeps failing never relaunches every tick.
- **Deterministic tick outcomes per finished epic:**
  - **Fresh, verified `ACCEPT` matching current watermark (and no newer
    unconsumed `epic-accept-request`):** raise one framed need
    `epic-acceptance-ready` (`Authorize`) linking the report and the
    plan/roadmap status, closed through `epic-sweep.ts --close-accepted`.
  - **Fresh, verified `ACCEPT-WITH-FOLLOWUPS` matching current watermark (and
    no newer unconsumed `epic-accept-request`):** raise one framed need
    `epic-acceptance-followups` (`Authorize`) linking the report and naming
    the children to move out and the plan/roadmap entries still present, settled
    and closed as [Closing an `ACCEPT-WITH-FOLLOWUPS` epic](#closing-an-accept-with-followups-epic)
    describes.
  - **Fresh, verified `REJECT` matching current watermark (and no newer
    unconsumed `epic-accept-request`):** raise one framed need
    `epic-acceptance-rejected` (`Decide`, class `reopen-or-waive`); launch
    nothing until `childWatermark`, `epicDescHash`, or an explicit
    `epic-accept-request` moves past it.
  - **No verdict, an invalid newest verdict, stale watermark/description, or
    newer `epic-accept-request`:** if `epic-accept` is enabled in the owner
    host's `repositories[].stages` and the retry bound above is not spent,
    plan one headless `/jig:accept-epic <KEY>` launch (bounded by pass deadline
    and account cap); otherwise raise `epic-acceptance-needed` (`Do`) naming
    `/jig:accept-epic <KEY>` and launch nothing until `childWatermark`,
    `epicDescHash`, or a newer `epic-accept-request` moves.

Need causes added across `plugin/dispatch/lib/dashboard-contract.ts`,
`plugin/shared/acts.ts`, `plugin/dispatch/lib/dashboard-acts.ts`, and
`plugin/ask/lib/waiting.ts`: `epic-acceptance-needed` (`Do`),
`epic-acceptance-ready` (`Authorize`), `epic-acceptance-followups`
(`Authorize`), and `epic-acceptance-rejected` (`Decide`, class
`reopen-or-waive`).

### Epic-scoped line query: `jig ask --epic <KEY>`

`jig ask --epic <KEY>` (with optional `--repo <owner/name|short>` and `--json`)
gives a person or `/jig:do-epic` one deterministic, read-only picture of an
epic across the tracker and the local dispatcher.

#### Bounded reads (`ADR-0021`) and `LineSnapshot` join

1. **Bounded tracker reads:** Resolve the repository and tracker via
   `plugin/ask/lib/pickup.ts` (`trackerAt`) and `plugin/ask/lib/local.ts`,
   normalize `<KEY>`, and run `getIssue(key)` and `issueComments(key)` (with
   write-permission verification for verdicts and waivers). Parse
   `execution-plan-v1` from the epic description first. Batch-fetch child pool
   facts via `poolIssues` / `issuesByKeys`. Only fetch per-child
   `listRelations` when open children are within a hard bound (at most 25 open
   children) and the epic lacks a current `execution-plan-v1` or needs live
   contradiction checks; above that bound, rely on `execution-plan-v1` and
   record the omitted relation reads explicitly in `sources` rather than firing
   unbounded N+1 requests.
2. **Local `LineSnapshot` join (zero extra forge/tracker calls):** Read
   `readLine(dispatcherRoot())` from `plugin/dispatch/lib/line-store.ts`. Match
   the epic key and every child key against `sessions` (including batch pickups
   via `links.items` / `covers`), `queue`, `needs`, `answeredHolds`, `carried`,
   `ready`, and `accounts` (total vs held slots and walled accounts), matching
   every epic and child by the resolved repository plus its key.
3. **Clean degradation without a dispatcher:** If `dispatcherRoot()` is null or
   no `LineSnapshot` exists, `jig ask --epic <KEY>` exits `0` with the full
   tracker, child census, execution-plan eligibility, and acceptance-verdict
   view, setting `dispatcher: { available: false, reason }` and noting the
   absent line snapshot in `sources`.

Output is one versioned JSON object (`--json`, schema `epic-ask/v1`) or a
compact plain-text card showing epic summary & verdict, child census &
execution-plan bands, active runs, waiting needs (with station addresses and
acts), ready-to-merge pull requests, idle/held children, and host slot
headroom. It writes nothing.

### Shared notebook and standing-grant plumbing

#### Shared notebook library (`plugin/shared/notebook.ts`)

Extract the core notebook logic from
`packages/harness/src/skills/orchestrate/notebook.ts` into `plugin/shared/notebook.ts`,
parameterized by:

```ts
export interface NotebookSpec {
  /** Subfolder under `$JIG_HOME`: `"orchestrate"` or `"do-epic"`. */
  namespace: string;
  /** Skill name used in generated resume prompts: `"jig:orchestrate"` or `"jig:do-epic"`. */
  skill: string;
  /** Required `## <Section>` headings in `state.md`. */
  sections: readonly string[];
  /** Soft line ceiling before `writeState` warns. */
  lineCeiling?: number;
}
```

- `packages/harness/src/skills/orchestrate/notebook.ts` becomes a thin CLI wrapper
  for `{ namespace: "orchestrate", skill: "jig:orchestrate", sections: STATE_SECTIONS }`,
  preserving its exact CLI, exit codes (`0` to `4`), and
  `$JIG_HOME/orchestrate/<topic>/` layout.
- `plugin/skills/do-epic/scripts/notebook.ts` is a sibling thin CLI wrapper for
  `{ namespace: "do-epic", skill: "jig:do-epic", sections: DO_EPIC_STATE_SECTIONS }`,
  writing to `$JIG_HOME/do-epic/<key>/`. For numeric tracker keys unique only
  within one repository (such as GitHub `#42`), the CLI accepts `--repo
  <owner/name>` (defaulting to the current checkout's slug) and scopes the
  folder slug as `<owner>-<repo>-42`, while team-prefixed keys (`ENG-42`) use
  `eng-42`.
- Both keep the exact same git-working-tree refusal (`enclosingWorkTree`),
  atomic `state.md` rewrite (150-line soft ceiling), and UTC daily append-only
  journal.

#### Widening `/jig:operator` § Under a standing grant and coordinator handoff

Widen `plugin/skills/operator/SKILL.md#under-a-standing-grant` so a
coordinating session of `/jig:do-epic` may exercise the exact same standing
grant as `/jig:orchestrate`:

- Identical closed list of mechanical recoveries: `rearm` of a transiently
  stopped re-armable drive (verified against `main`'s release `jig dispatch line --json` with no
  needs on that PR and a fresh repo read), **Release the claim** on a stalled
  pickup with no PR and null question, and **Run it again** on a failed
  follow-up with null question.
- Identical discipline: given explicitly by the person in conversation (never
  inferred), recorded in the notebook's journal and `## Cautions`, checked
  against the journal before every send (deduped by repository-qualified address
  and, for drives, head commit), logged as a pending entry before invoking
  `/jig:operator` in a fresh session, and reconciled on return or handover.
- **Handoff and mutually exclusive ownership with `/jig:orchestrate`:**
  `/jig:orchestrate` shapes a loosely bounded topic into recorded decisions, a
  reviewed plan, and filed/started epics. Once an epic is handed to
  `/jig:do-epic <KEY>`, `/jig:orchestrate` records the handoff in its `## Links`
  and stops issuing standing-grant recoveries for that epic's children. At most
  one coordinator owns standing-grant recovery for any epic at a time, and
  `/jig:do-epic`'s grant wording names the specific epic key it covers so two
  coordinators never race on the same child pull requests.

### Line-steering coordinator: `/jig:do-epic`

`/jig:do-epic <epic>` lives at `plugin/skills/do-epic/` (`SKILL.md`,
`README.md`, and `scripts/notebook.ts`). It steers one epic end to end:

1. **Open or resume the notebook** (`$JIG_HOME/do-epic/<key>/`) and run
   `jig ask --epic <KEY> --json` to ground every turn in fresh facts.
2. **Plan check:** If the epic lacks an execution plan, has a stale structure
   hash, has unplanned children (`epic-plan` need), or has scope candidates,
   hand off to `/jig:plan-epic <KEY>` in a fresh session and bring approval
   rows to the person.
3. **Start & monitor:**
   - *On a dispatcher host:* start the epic (or approved children) via
     `tracker.ts start "<KEY>" --to <identity>` once the person approves
     starting; on each return, read `jig ask --epic <KEY> --json`, surface
     parked decisions and ready-to-merge PRs in one numbered list, apply only
     standing-grant mechanical recoveries through `/jig:operator`, and watch
     for idle slot capacity.
   - *Without a dispatcher:* pick the next eligible child via
     `select_execution_issue.ts` (or batch candidates via
     `packages/harness/src/skills/work-batch/candidates.ts "<KEY>"`), guide local
     `/jig:do-item` or `/jig:work-batch` runs one at a time, wait for the
     person to merge, run `/jig:followup`, and note that `jig dispatch` enables
     parallel unattended execution.
4. **Acceptance & closure:** Once all ordinary children settle (or when
   `jig ask --epic <KEY>` reports finished-but-open / tail-only), ensure a
   fresh-context `/jig:accept-epic <KEY>` pass runs (or read the dispatcher's
   verdict):
   - On `ACCEPT`: present the sourced report and deterministic plan/roadmap
     removal status for operator-mediated closure; on confirmation, run
     `epic-sweep.ts --close-accepted` with its content-bound scope input to
     close the epic.
   - On `ACCEPT-WITH-FOLLOWUPS`: present the proposed bugs and follow-ups, the
     children to move out and plan/roadmap leftovers; file what the person
     approves, and on confirmation run `epic-sweep.ts --settle-followups`, as
     [Closing an `ACCEPT-WITH-FOLLOWUPS` epic](#closing-an-accept-with-followups-epic)
     describes. Hand the status-page cleanup to a pull request.
   - On `REJECT`: present what keeps the main promise from working and the proposed gap sub-issues for
     the person's scope approval ([ADR-0031](../docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)),
     file approved gaps via `/jig:file-issue`, re-plan via `/jig:plan-epic`,
     or send `jig send pickup@<owner>/<name> <KEY> accept` if the person
     requests a re-run after external evidence changed.
5. **Hand over before context fills** using the same notebook handover protocol
   as `/jig:orchestrate`.

### Place in the delivery loop and configuration

[docs/LIFECYCLE.md](../docs/LIFECYCLE.md) updates the `epic close` row to name
`/jig:accept-epic` for the acceptance verdict and `epic-sweep.ts` for closure,
and adds `/jig:do-epic` in the loop beside `/jig:orchestrate` as the
single-epic coordinator.

Configuration added in Wave 1 (documented in
[CONFIGURATION.md](../plugin/CONFIGURATION.md) and checked by
`plugin/skills/audit/config-schema.yaml`):

- Machine file (`~/.jig/dispatch.yaml`): `repositories[].stages` accepts
  `epic-accept` (owner-host opt-in for headless `/jig:accept-epic` launches).
- Opt-in `epic-close` (gated on pass credential isolation or attested human
  confirmation): `dispatch.epic_closure: human | auto-on-accept` (default
  `human`, read from the default branch) and machine-file stage `epic-close`.

## Build order

One pull request per step. Each pull request is shippable alone and updates
tests, documentation, and the audit where applicable. Steps 1–3 are built on
`main`; step 4 and the steps after it are not built yet.

### Wave 1 — Epic acceptance stage (detailed)

1. **Write-verified comment trust, `editedAt`-safe verdict reader, and
   `epic-acceptance-meta` registration.** Enforce repository write-permission
   checks via `plugin/shared/trusted-authors.ts` (failing closed on
   `unverifiedAuthority`) in
   `plugin/shared/tracker/github/tracker.ts` and verified
   workspace write membership in Linear/Jira for verdict, waiver, claim, and
   sweep reads. Update `plugin/shared/epic-closure.ts` with `editedAt`-safe
   timestamp validation and `newestEpicAcceptance` (preserving
   `newestEpicVerdict`) returning `invalid` when the newest verdict comment is
   invalid rather than falling back to an older one, plus the deterministic
   `childWatermark` hash helper.
   Register `epic-acceptance-meta`, `epic-accept-claim`, and
   `epic-accept-request` in `plugin/shared/records/registry-forge.ts`, update
   `plugin/RECORDS.md`, and regenerate
   [comment-markers.md](../plugin/protocol/comment-markers.md) and
   `plugin/protocol/data/comment-markers.json`.
2. **Add `/jig:accept-epic` skill and `epic-sweep.ts --settle-followups` /
   `--close-accepted`.**
   Create `plugin/skills/accept-epic/` (`SKILL.md`, `README.md`,
   `scripts/accept-epic.ts`, and tests against an in-memory tracker and
   recorded GitHub/Linear/Jira responses): deterministic snapshot of epic +
   full child list + relations + comments + deterministic integration-branch
   plan/roadmap check (reusing `containsEntry` in
   `plugin/shared/pickup/epic-sweep-plan.ts`) +
   `manualOps`/operator-checklist check; `childWatermark` & `epicDescHash`
   computation; comment posting with `epic-acceptance-meta` + last-line
   `<!-- epic-acceptance-verdict: ... -->`; refusal to close the epic or file
   unapproved gap issues. Add `--settle-followups` and `--close-accepted` to
   `packages/harness/src/skills/do-item/epic-sweep.ts` and
   `packages/harness/src/skills/do-item/lib/epic-sweep-tracker.ts`, both without a
   synthetic sweep proposal: `--settle-followups` moves out the bound children,
   records the bound operator steps of a verified `ACCEPT-WITH-FOLLOWUPS`
   and closes the epic under a person's confirmation, and `--close-accepted`
   closes only a verified, clean `ACCEPT` (no tails, plan/roadmap removal
   verified) under a person's confirmation.
   Update `docs/LIFECYCLE.md` and `plugin/MECHANISMS.md`.
3. **Tighten `reconcile_parent_status.ts` and `/jig:do-item` Step 5a now that
   `/jig:accept-epic` exists.** Update `/epic-acceptance-review` →
   `/jig:accept-epic` in
   `packages/harness/src/skills/do-item/reconcile_parent_status.ts` and
   `tools/packages/harness/resolve-review-comments/severity-mapping.test.ts`;
   add optional `acceptance` input and the `"acceptance_required"` and
   `"followups_required"` verdicts so
   epics (`parentIsEpic !== false`) return `set_status: done` strictly on a
   clean `ACCEPT` verdict or a recorded human waiver (never on `REJECT`, a
   missing or invalid newest verdict, or `ACCEPT-WITH-FOLLOWUPS`, which
   returns `"followups_required"`). Update
   `/jig:do-item` Step 5a (`plugin/skills/do-item/SKILL.md` and
   `plugin/skills/do-item/references/epics-and-subissues.md`) so `ACCEPT`
   closures route through `epic-sweep.ts --close-accepted` (matching
   `/jig:followup`) rather than direct `tracker.ts transition <EPIC> done` on
   shared-login hosts.
4. **Dispatcher finished-but-open & tail-only detection, owner-host
   `epic-accept` stage, framed human close needs, and `jig send ... accept`.**
   Fix `served-walk-inputs.ts`, `served.ts`, and `served-reads.ts` so open,
   `in_progress`, `in_review`, and `ops_pending` finished-but-open epics and
   complete-read (`unread.length === 0`) tail-only epics surface in
   `ServedReading.finishedEpics`, while excluding `isEpicPickup` items from
   `got.claimed`. Replace the hard `onePage` throw for >100 GitHub sub-issues
   in `plugin/shared/tracker/github/reports.ts` and
   `dispatch-source.ts` with a bounded check that isolates single-epic failures.
   Cache finished-epic reads via `view.itemFact`, cap per-tick inspections at 5,
   restrict `epic-accept` launches to the owner host with `epic-accept-claim`
   deduplication (exit settlement, tick backstop reconciliation, bounded crash
   lease expiry, supersession by a newer `epic-accept-request`, and request
   consumption recorded in the claim before launch), add
   `jig send pickup@<owner>/<name> <EPIC> accept` (updating
   `plugin/shared/send-verb-values.ts`, regenerating
   [addresses.md](../plugin/protocol/addresses.md), and updating
   `plugin/skills/operator/SKILL.md`), wire `epic-acceptance-needed` /
   `epic-acceptance-ready` / `epic-acceptance-followups` /
   `epic-acceptance-rejected` across
   `dashboard-contract.ts`, `plugin/shared/acts.ts`,
   `plugin/dispatch/lib/dashboard-acts.ts`, and `plugin/ask/lib/waiting.ts`,
   and update `plugin/CONFIGURATION.md`, `plugin/MECHANISMS.md`, and
   `plugin/skills/audit/config-schema.yaml`.

### Wave 2 — Epic-scoped query and line-steering `/jig:do-epic` (one line per step)

5. **Add read-only `jig ask --epic <KEY>` (`epic-ask/v1`)** joining bounded
   governed tracker reads, `execution-plan-v1`, verified acceptance verdict,
   and local `LineSnapshot` (`plugin/dispatch/lib/line-store.ts`) with clean
   no-dispatcher degradation.
6. **Extract `plugin/shared/notebook.ts`** from
   `packages/harness/src/skills/orchestrate/notebook.ts` with namespace, skill, and
   repo-scoped numeric key support, leaving `/jig:orchestrate` behavior
   identical.
7. **Widen `/jig:operator` § Under a standing grant** to cover `/jig:do-epic`
   with mutually exclusive epic-scoped ownership and identical journal-first
   deduplication.
8. **Add `/jig:do-epic` skill** (`plugin/skills/do-epic/`) with dispatcher-host
   steering, `/jig:orchestrate` handoff protocol, clean local degradation
   (`select_execution_issue.ts` / `work-batch/scripts/candidates.ts`), notebook
   handover, acceptance/rejection closure loop, and `docs/LIFECYCLE.md` / audit
   updates.

### Gated on pass credential isolation — Opt-in deterministic `epic-close`

9. **Add opt-in `dispatch.epic_closure: auto-on-accept` and `epic-close`
   stage** (waits on separate pass credentials or attested human
   confirmation): deterministic tick-side closure on clean `ACCEPT` with
   independent re-reads and deterministic plan/roadmap heading verification.

## Left out

- **Auto-closing epics under a shared login.** Wave 1 keeps closure
  human-confirmed; opt-in `epic-close` waits on separate pass credentials or
  attested human confirmation so an unattended pass cannot satisfy its own
  closure authority.
- **Replacing or duplicating `jig dispatch` inside `/jig:do-epic`.** Child
  scheduling, overlap admission, auto-batching, drive monitoring, and delegated
  merges remain deterministic tick responsibilities; `/jig:do-epic` never
  spawns raw worker sessions or edits code.
- **Automatic scope expansion on `REJECT`.** Gap sub-issues proposed by
  `/jig:accept-epic` always wait for human approval
  ([ADR-0031](../docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)).
- **Automatic closure on `ACCEPT-WITH-FOLLOWUPS` or with remaining tails.**
  Moving children out, moving person checks, and finishing plan/roadmap edits stay
  human-confirmed through `epic-sweep.ts` or `/jig:do-epic`.
- **Automatic epic planning by the dispatcher.** Stale or missing execution
  plans continue to raise `epic-plan` needs for a person or `/jig:do-epic` to
  run `/jig:plan-epic` ([epic-planner.md § Left out](epic-planner.md#left-out)).
- **Multi-epic portfolio steering and cross-epic prioritization.** Declared
  priorities and the overview belong to plan item 58
  ([priorities-and-overview.md](priorities-and-overview.md)); `/jig:do-epic`
  steers one epic at a time.

## Review

Reviewed on 2026-12-13 by a reviewer with fresh context (an adversarial
red-team subagent that did not write the design), against this design, its
plan item and its roadmap entry on top of commit `aff1b6cfc` (`PASS`),
before any step is built. This attestation covers that revision only;
subsequent design amendments are reviewed through their pull request.
