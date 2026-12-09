# plan.json: the judgment contract

## Contents

- [The file](#the-file)
- [Fields](#fields)
- [Why the rules are what they are](#why-the-rules-are-what-they-are)
- [Execution Plan pickup contract](#execution-plan-pickup-contract)

`plan.json` is everything `/jig:plan-epic` cannot derive mechanically. The
parser (`scripts/lib/plan.ts`) is strict: an unknown key, a malformed issue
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

Every string is a single line: a line break in a reason would open a Markdown
block the plan never had, so the parser refuses it. A lane name holds no `*` or
backtick, since it is rendered in bold.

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
together: [`do-item/scripts/lib/execution-plan.ts`](../../do-item/scripts/lib/execution-plan.ts).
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
