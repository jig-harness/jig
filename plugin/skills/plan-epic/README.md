# plan-epic: keep an epic's order true

**What problem this solves.** An [epic](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) is an issue whose
sub-issues are each delivered as their own pull request. Its children can run in
parallel only when something says what really has to come first. Without that,
the dispatcher starts an epic's children without knowing their order, the order
lives in prose a reader cannot check, and a blocker in the tracker can disagree
with the plan without anyone noticing. A plan written by hand also goes out of
date the moment the epic changes: a child is added, merged or canceled, and
nothing works the order out again.

`/jig:plan-epic <epic>` reads the epic and its children through Jig's tracker
interface, records each real dependency as the tracker's own `blocks` relation,
and writes the epic's [execution plan](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md): a readable section
with a step table, and the `execution-plan-v1` block that `/jig:do-item` and the
dispatcher read. It works on GitHub Issues, Linear and Jira alike. Run it again
whenever the epic's shape moves, and the mechanical changes apply on their own
while the changes that need judgment wait for one approval from a person. The
agent's procedure is [SKILL.md](SKILL.md); the file the agent edits is described
in [references/plan-schema.md](references/plan-schema.md).

## What it does

The work splits in two:

| The script does | The session that runs it does |
| --- | --- |
| Reads the epic and its children, failing closed on any listing it could not read to the end | Decides which children are obsolete, duplicates or already done |
| Finds what is wrong: cycles, stale, outside or reversed blockers, missing sizes, a plan out of date | Decides which order between two children is real, and in which direction |
| Works out priorities from one rule | Groups children into lanes and batches and states the intent |
| Renders the section, its step table and its dated stamp | Gives a reason for any priority that departs from the rule |
| Lists the changes, applies them, checks them again | Shows the changes that need approval to a person |

A **lane** is a group of related children, named for the reader; being in one
lane orders nothing. A **human gate** is a step that waits on a person before an
agent may start it. A **precedence band** is a step's depth in the order: band 1
waits on nothing in the plan, and a later step waits only on its own
predecessors, so a band is a depth, never a barrier. The **critical path** is the
longest chain of children, each weighted by its size; its children take the
epic's priority and every other open child sits one step below it. All of these
are in the [glossary](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md).

Plans are **parallel by default**. An edge is added only for a real dependency or
a severe overlap (the same mutable data or operator state, an area marked
`serialize` in the change-area catalog, the same structure rewritten); two
children that merely touch some of the same files get no edge, because the
dispatcher weighs that overlap against waiting.

Each dependency is written as a native `blocks` relation first, read back, and
only then mirrored in the section's block, so the tracker's board, the people who
read it and the plan agree
([ADR-0015](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0015-relationships-live-in-the-tracker.md)).
A conflict (two children that must not run at once) has no native relation, so
it lives in the plan and its block only, with the lanes, the human gates and
each edge's reason.

## The loop

1. `snapshot` and `lint` read the epic and list what is wrong.
2. The session reads the epic's and each open child's description and comments,
   and edits `plan.json` (closures, edges with reasons, lanes, overrides, human
   gates, notes).
3. `propose` lists the changes: those that **apply on their own** (writing a
   planned blocker, removing a blocker whose source was canceled, rendering the
   section) and those that **need approval** (every closure, every priority
   change, dropping a live blocker, replacing a section the planner did not
   write).
4. `apply` reads the tracker again, writes in a fixed order, checks each write
   against what the approval was for, and stops at the first difference it does
   not explain. A person's approval is a digest of the rows they saw: if the epic
   or the plan has moved since, nothing is written.

`sweep` ranks every open epic by plan health. It batches tracker reads and
writes nothing. Upstream,
[`/jig:file-issue`](../file-issue/README.md) files the epic and its children;
downstream, `/jig:do-item`, `/jig:work-batch` and the dispatcher pick children up
in the order the relations and the block allow. The stage is described in
[the lifecycle](https://github.com/jig-harness/jig/blob/main/docs/LIFECYCLE.md); the practice behind it is
[M9, tasks and memory](https://github.com/jig-harness/jig/blob/main/modules/M9-tasks-memory/README.md), and the design is
[design/epic-planner.md](https://github.com/jig-harness/jig/blob/main/design/epic-planner.md).

## When the epic's shape changes

- **A child added after the plan** is placed by `init-plan`: in a lane of its own
  with no edge (plans are parallel by default), and held as a human gate until a
  planning session has read it against its open siblings and marked it
  assessed, so an open step with no blocking edge never becomes eligible
  unexamined. Its rule priority, and any edge a session gives it, wait for the
  approval. While they wait, `apply` still writes the rest and a section that
  leaves them out, holding every child they touch; the approved run lifts the
  hold. `propose` and `apply` name each [placed child](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#placed-child), so a person can give it an
  edge. The field is described in
  [references/plan-schema.md](references/plan-schema.md#children-added-after-planning-placed).
- **A child the plan leaves out** is reported by `lint` as `not-in-plan`: the
  dispatcher holds it until the epic is planned again.
- **Work the epic's scope does not need** ([ADR-0031](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)).
  `lint` and `propose` list a not-started child that carries a mechanical sign
  (its live priority is set and both its live and rule-derived priorities are
  below the rule's baseline for the epic's children, or it waits on
  an unfinished issue outside the epic) as a [scope candidate](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#scope-candidate). Whether the epic's
  goal is met without it is the session's judgment. A move to a [follow-up epic](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#follow-up-epic)
  (or the backlog) is always an approval row, never applied on a rule alone, and
  `apply` writes it only for a child that has still not started: it records the
  move on the epic, links the follow-up epic and the child with `related`, and
  reparents last, so a rerun finishes it without filing a second epic. A new
  follow-up epic is filed unassigned and without a priority: a person sets its
  priority and decides when it starts. The field is described in
  [references/plan-schema.md](references/plan-schema.md#moving-work-out-moves).

A dispatched pass has nobody to approve: it applies the mechanical rows and parks
the rest as one decision that names the digest (`decision` writes it). The answer
"approve as shown" runs `apply` with that digest, which writes nothing if the epic
moved since; after two such mismatches the pass asks a person to run the planner
instead.

When an epic was filed with its sub-issues and has no rendered plan yet, the
handoff is described in
[references/filing-handoff.md](references/filing-handoff.md).

## Configuration

| Setting | Default | Meaning |
| --- | --- | --- |
| `plan_epic.ops_check_command` | none | Checks that an operator's step after a merge is complete, for a child waiting on one. Runs without a shell, gets the child's key as its one argument, is stopped after 60 seconds, and prints one JSON line `{"complete": true, "evidence": "..."}`. Only `complete: true` with evidence lets the planner propose closing such a child; without the command it never closes one. For a merged issue, the post-merge close asks it only when the issue's own label, operator checklist or an unread label or description shows a step is owed; an issue that owes none closes without asking, and an answer short of complete with evidence keeps it open |
| `plan_epic.max_plan_age_days` | 30 | Age after which `lint` calls a plan old |
| `plan_epic.scope.candidates` | `propose` | `propose` accepts a `moves` entry for a child the scope does not need; `report` only lists candidates |
| `plan_epic.scope.destination` | `follow_up_epic` | Where a moved child goes: a follow-up epic, or `backlog` with no parent |
| `plan_epic.scope.signs` | `both` | Which mechanical signs make a child a candidate: `priority_rule`, `outside_work`, `both` or `none` |
| `plan_epic.scope.follow_up_type` | `chosen` | The type of a new follow-up epic, or a mapping from the original epic's type |
| `do_item.execution_plan_block` | `execution-plan-v1` | The block's name |
| `issue_tracker.*` | | Tracker, team, states and the epic, human-in-the-loop and manual-operations labels |

No setting turns off a person's approval of a move. The full reference is
[CONFIGURATION.md](../../CONFIGURATION.md).

## Exit codes

`0` done · `1` failure · `2` usage or a plan that does not fit · `3` drift: the
approval or the tracker moved, nothing further written · `4` apply stopped
partway or left residue · `5` to `11` the tracker's failure classes, passed
through · `12` local contention · `13` lint found a blocking finding · `14` the audit comment failed to
post · `15` the tracker changed the rendered plan section on save so its read-back did not match.
