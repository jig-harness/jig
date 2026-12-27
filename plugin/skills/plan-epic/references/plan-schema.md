# plan.json: the judgment contract

## Contents

- [The file](#the-file)
- [Fields](#fields)
- [Children added after planning: `placed`](#children-added-after-planning-placed)
- [Moving work out: `moves`](#moving-work-out-moves)
- [Why the rules are what they are](#why-the-rules-are-what-they-are)
- [Execution Plan pickup contract](#execution-plan-pickup-contract)

`plan.json` is everything `/jig:plan-epic` cannot derive mechanically. The
parser ([`plan.ts`](https://github.com/jig-harness/jig/blob/main/packages/harness/src/skills/plan-epic/lib/plan.ts)) is strict: an unknown key, a malformed issue
key or a missing reason is an error, never ignored. Issue keys are the keys of
any tracker: `ENG-12` on Linear and Jira, `#12` on GitHub Issues.

## The file

```json
{
  "epic": "ENG-100",
  "epicPriority": 2,
  "intent": "Ship the API, then the interface that uses it.",
  "criticalPathRationale": "The interface cannot start until the API contract exists.",
  "edges": [
    { "from": "ENG-101", "to": "ENG-102", "kind": "dependency", "reason": "the interface calls the new API" },
    { "from": "ENG-103", "to": "ENG-104", "kind": "conflict", "reason": "both rewrite the same schema; the smaller change goes first" }
  ],
  "lanes": [
    { "name": "backend", "issues": ["ENG-101", "ENG-103"] },
    { "name": "interface", "issues": ["ENG-102"] },
    { "name": "rollout", "issues": ["ENG-104"] }
  ],
  "closures": [
    { "issue": "ENG-105", "as": "duplicate", "duplicateOf": "ENG-101", "reason": "same scope, filed twice" }
  ],
  "priorityOverrides": [
    { "issue": "ENG-104", "priority": 3, "reason": "paced by a person's review time, not by the chain" }
  ],
  "gates": [
    { "issue": "ENG-101", "gate": "human", "reason": "a stakeholder must approve the contract first" }
  ],
  "batches": [],
  "notes": ["No issue covers the epic's own acceptance notes; file one with /jig:file-issue."]
}
```

On GitHub Issues the same file names `#101`, `#102` and so on.

## Fields

| Field | Required | Meaning |
| --- | --- | --- |
| `epic` | yes | The epic this plan is for; must match the snapshot. |
| `epicPriority` | no | 1 to 4. Present only to change the epic's own priority: an approval row. |
| `intent` | yes | One line. `init-plan`'s `TODO` placeholder is refused. |
| `criticalPathRationale` | when the critical path has at least two children | One line explaining why that chain controls delivery. `init-plan` pre-fills a `TODO` that `propose` refuses for such a path. |
| `edges[]` | no | `from` lands before `to`. At least one end is a child; the other may be outside the epic. `kind` is `dependency` or `conflict`; `reason` is concrete. A conflict whose predecessor carries the manual-operations label (`issue_tracker.labels.manual_ops`) requires `conflictSurfaceKinds` and, when repository files are among them, `conflictFiles` with the overlapping paths. For a predecessor outside the epic, set `manualOpsPredecessor: true` only after verifying its labels in the tracker. |
| `lanes[]` | yes when children are open | Every open child (after closures) in exactly one lane. |
| `closures[]` | no | `as`: `done`, `canceled` or `duplicate` (with `duplicateOf`). Children only. A child waiting on an operator step may be closed only on a positive ops check. |
| `priorityOverrides[]` | no | 1 to 4 with a reason; blocker propagation still applies after. |
| `gates[]` | no | Extra per-issue `human` checkpoints for open children without the human-in-the-loop label; each requires a reason. The label `issue_tracker.labels.hitl`, and any of its `<hitl>:<stakeholder>` facets, always makes a human gate and the plan cannot weaken it. A gate is a hexagon in the graph and `/jig:do-item` honours it at pickup. |
| `batches[]` | no | At least two open children each; rendered as advisory candidates. `/jig:work-batch` selects from fresh live candidates at pickup. |
| `notes[]` | no | Rendered verbatim: gaps, splits, cross-epic context. |
| `placed[]` | no | Open children added since the last rendered plan, each `{ "issue", "assessed" }`; `init-plan` writes it. [Below](#children-added-after-planning-placed). |
| `moves[]` | no | Not-started children the plan moves out of the epic, each an approval row. [Below](#moving-work-out-moves). |

Every string is a single line: a line break in a reason would open a Markdown
block the plan never had, so the parser refuses it. A lane name holds no `*` or
backtick, since it is rendered in bold.

## Children added after planning: `placed`

A child that is open and was not in the last rendered plan is **placed**.
`init-plan` writes `"placed": [{ "issue": "ENG-110", "assessed": false }]` and
gives each new child that no live blocker ties to an open sibling a lane of its
own, named `<KEY> — added after planning`, with no edge: plans default to
parallel. A new child that does have a live blocker with a sibling keeps the
`TODO` lane and the `TODO` reason on that edge, as any unreviewed relation does.
Each entry must be an open child, once.

- **`assessed: false` holds the child.** The section and its block list it as a
  human gate with the reason "added after planning; held until a planning
  session assesses it against its open siblings", so an open step with no
  blocking edge never becomes eligible unexamined. The hold is derived, never
  written to `gates[]` (`propose` refuses a gate that uses it).
- **The session sets `assessed` to `true`** after reading the child's
  description and comments and finding no dependency or overlap with an open
  sibling, or after giving it the edges it needs. The hold is gone from the next
  render.
- **An edge for a placed child, and its rule priority, are approval rows.** An
  `edges[]` entry with a placed child at either end, and a priority change the
  rule gives it (an override is a priority change too), wait for the approval;
  a child that already has the rule's value has no row.
- **A provisional section.** When every row awaiting approval is such a row (or
  a move), `apply` without `--approve` still writes the rows that apply on their
  own and a section that leaves the awaiting edges and priorities out, with
  every child they touch held as a human gate ("held until the approval of its
  pending plan change"). The approved run writes the full section without the
  hold. The digest hashes only the rows awaiting approval, so the provisional
  section never changes it. With any other kind of row awaiting approval, no
  section is written before the approval.
- **Planning again after a provisional section** places a child added after
  planning again (unassessed) when the section was holding it for a pending
  edge, priority or move; the pending change is not in the new skeleton, and
  `init-plan --out` prints a `NOTE:` line for it. An established sibling at the
  far end of a pending edge is not placed; it is held again only through the
  re-gated edge of the placed child.
- **`propose` and `apply` name each placed child**, whether it was assessed, and
  whether it stands alone in a lane with no edge, so a person can give it one.

## Moving work out: `moves`

A child the epic's designed scope does not need can leave for a follow-up epic
([ADR-0031](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)).

```json
"moves": [
  {
    "issue": "ENG-120",
    "sign": "outside-work",
    "reason": "waits on another team's API, which nobody has scheduled",
    "to": { "newEpic": { "title": "Follow-up: partner API work", "type": "Chore" } }
  }
]
```

- `sign` is `not-needed` (the epic's goal and criteria are met without it, the
  session's judgment), `priority-rule` (below the baseline the rule gives the
  epic's children) or `outside-work` (a blocker outside the epic that is not
  finished). `lint` and `propose` list the children that carry a mechanical
  sign; `plan_epic.scope.signs` says which signs count, and `not-needed` always
  does.
- `to` names exactly one of `{ "epic": "<KEY>" }` (an open follow-up epic),
  `{ "newEpic": { "title", "type"? } }` (filed unassigned, with the epic label)
  and `{ "backlog": true }` (no parent). `plan_epic.scope.destination` allows
  the epic forms or the backlog, and `plan_epic.scope.follow_up_type`, when a
  mapping, fixes `newEpic.type` from the original epic's type and refuses a
  contradicting one. The destination is never the original epic.
- Only a child that has not started moves: its state is triage, backlog or
  unstarted. `propose` refuses any other, and `apply` checks again, with a fresh
  read and for a claim and an open pull request, before it writes; an answer it
  cannot read refuses the move.
- A moved child leaves the plan: it appears in no lane, edge, closure, override,
  batch or gate. `plan_epic.scope.candidates: report` refuses every move.
- **A move is always an approval row.** Until it is approved, a provisional
  section holds the child as a human gate in the lane `Pending scope move`.
- **Apply order**, so a rerun finishes it and never files twice. Before the
  run's first write, every moved child is checked once more. Then, per move: the
  record on the original epic (a comment with the child, the reason, the
  destination, the approved digest and a token, worded as an approved move being
  carried out); the follow-up epic, found again if an earlier run filed it
  (first by the key recorded on the epic, then by its `related` links, then by
  the token) and otherwise filed unassigned, without a priority and with the
  epic label, its key recorded on the original epic at once; the `related`
  relations (the follow-up epic and the child, each to the original epic); and
  the reparenting last, after one more check that the child has not started. A
  refusal at that last check posts a marked retraction on the epic, and a rerun
  treats a retracted record as none. Only comments whose author the tracker
  verifies as the planner's own credential or a repository writer count (the
  adapter's verified comment fact, never a relationship label), and a found
  issue counts only with the epic label. An existing destination epic must be
  an epic, unassigned and not started.
- **A move stopped partway** is finished by proposing and applying again: apply
  reads the epic as it is, and an approval whose digest no longer matches writes
  nothing, so it fails closed and a fresh proposal and approval follow. A person
  sets the new follow-up epic's priority; ranking grants no authority to start.

## Why the rules are what they are

- **Plans are parallel by default.** An edge is for a real dependency (one child
  needs what another delivers) or a severe overlap (the same mutable data or
  operator state, an area the change-area catalog marks `serialize`, the same
  structure rewritten). Two children that touch some of the same files get no
  edge: the dispatcher weighs that overlap against waiting.
- **Edges are precedence, whatever their kind.** A conflict has no natural
  direction, so its reason carries the tie-break, and the whole set must stay
  acyclic (`propose` refuses a cycle). A `dependency` edge becomes a native
  `blocks` relation, written before the plan section is rendered and read back;
  a `conflict` edge has no native form and is held by the plan and its block
  only. The block carries both
  ([ADR-0015](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0015-relationships-live-in-the-tracker.md)).
  A conflict with a manual-operations predecessor and only `repository-files` in
  its surface set is recorded as merge-only precedence: `/jig:do-item` checks that
  the predecessor's pull request merged, and the successor need not wait for an
  unrelated operator step. If any other surface is present, the precedence waits
  for the predecessor to finish.
- **Batch opportunities are advisory.** `/jig:work-batch` derives a fresh
  proposal from live tracker state at pickup; its selected issues can differ
  from the groups recorded here.
- **A child waiting on an operator step is closed only on evidence.** The
  planner never closes one on its own say. With `plan_epic.ops_check_command`
  configured, only an answer `{"complete": true, "evidence": "..."}` lets the
  planner propose the closure, as an approval row. Any other answer keeps the
  child open and is reported; with no command it is never closed.
- **Every live blocker touching an open child must be in the plan, or it is
  removed.** Otherwise the plan and the tracker disagree and the next run cannot
  tell a deliberate omission from drift. `init-plan` pre-fills every live one
  so dropping one is an explicit act, and an approval row. A relation a person
  added by hand comes back with a `TODO` reason that `propose` refuses until it
  is confirmed, re-kinded or dropped. A live relation over a pair the plan
  holds as a `conflict` is one the plan does not hold as a dependency, so
  `propose` lists its removal as an approval row; a conflict is never a native
  relation.
- **Relations between finished issues are history**, not plan, except a
  canceled child's outgoing blocker: that stale edge is removed even when its
  target is outside the epic.
- **A blocker whose source is canceled is stale** and is removed without
  approval. If the canceled work was superseded, add an edge from its
  successor.
- **Priorities are derived, not authored**, so a sweep yields one scale across
  epics. A critical-path child takes the epic's priority, every other open child
  one step below, an override with a reason replaces that, and a blocker is
  never less urgent than what it blocks, applied after the overrides. The plan
  renders an override's requested value and reason so re-planning can recover it
  even when blocker propagation raises the live priority. Priorities are written
  through the priority facet's store.
- **Idempotency does not compare Markdown.** A tracker rewrites Markdown when it
  saves it (`-` bullets come back as `*`). The section ends with a stamp
  carrying a hash of what was rendered and a hash of the planned structure (open
  children, sizes, human gates, and the blockers that touch them); the section
  is rendered again only when the render hash differs, and `lint` reports
  `plan-stale` when the live structure no longer matches.
- **Declining an approval row is a plan edit**, never a partial apply: a
  half-applied changeset would leave the rendered plan describing closures or
  priorities the tracker does not have.
- **The stamp is dated.** Its form is `plan-epic:v2 planned=<UTC ISO minute>
  structure=<hash> render=<hash>`. `planned` and the visible `Planned
  YYYY-MM-DD by /plan-epic` line are excluded from the render hash and change
  only when rendered content changes; a structure-only refresh keeps the prior
  minute. `lint` emits `plan-aged` when a structurally current plan is older
  than `plan_epic.max_plan_age_days` (30 by default; the `--maxPlanAgeDays` flag
  overrides it). A version 1 stamp is recognised for a one-time automatic
  version 2 render.
- **Issue links live in the step table.** The table always carries each issue's
  link. The Mermaid graph is drawn only where the tracker renders Mermaid
  (GitHub Issues and Linear do, Jira does not) and is visual only.
- **Outside-epic edges remain visible.** An open child may depend on an outside
  predecessor or block an outside successor. Both endpoints and their edge
  appear in the graph, with outside issues in a dashed subgraph; the step table
  records incoming blockers and their reasons.
- **Start now uses the recorded state.** An ordinary blocker must be finished. A
  repository-file-only conflict after a manual-operations predecessor also
  clears when that predecessor reaches the tracker's operator-pending state,
  because the delivering pull request has merged by then. `/jig:do-item` still
  checks the live pull request at pickup.
- **Sizes are the size facet's values** (`xs`, `small`, `medium`, `large`,
  `xl`), weighing 1, 2, 4, 8 and 16 on the critical path; a child with no size
  weighs as `medium`, and `lint` flags it.

## Execution Plan pickup contract

The epic's description embeds one fenced JSON block, named by
`do_item.execution_plan_block` (`execution-plan-v1` by default), under the
`## Execution Plan` heading. Its format module holds the reader and the writer
together: [`shared/pickup/execution-plan.ts`](https://github.com/jig-harness/jig/blob/hub-1.0/packages/harness/src/shared/pickup/execution-plan.ts).
The writer checks that the reader accepts what it emits before anything is
written to a tracker, and the reader refuses any field it does not know.

The block's `steps` hold issue keys, precedence bands, lanes and agent or human
gates; `edges` preserve the planner's edge metadata and add `completion:
done|merged`, where `merged` means a repository-only conflict that needs the
delivering pull request's evidence rather than a finished state. Explicit
`gates` keep their human reasons, including gates on children that are currently
closed. A precedence band is a step's depth in the order, never a barrier:
band 1 waits on nothing in the plan, and a later step waits only on its own
predecessors and live blockers.

Only `/jig:plan-epic` renders the block; the filing skill never authors a second
shape. `/jig:do-item` validates it and reads live blockers before selecting a
child. Prose remains for people; a plan with prose only must be rendered again
before pickup.
