---
name: plan-epic
description: "Order an epic's sub-issues, write native blocks relations and the execution plan, or sweep epics by plan health. Not for filing or splitting (file-issue), batching (work-batch), or starting a child (do-item)."
disable-model-invocation: true
argument-hint: "<epic-key> | sweep"
allowed-tools: "Read Grep Glob Write Bash(bun *) AskUserQuestion"
---

# Plan an epic: order, lanes, blockers, priorities, upkeep

An epic's order decays the moment it is written: children get added, merged,
deferred and canceled, and nothing works out the order again. This skill makes
the plan something you **re-run**, not something you write once. It reads the
epic and its children through the tracker interface, writes each real
dependency as the tracker's own `blocks` relation, and writes the epic's
`## Execution Plan` section, whose `execution-plan-v1` block is what
[`/jig:do-item`](../do-item/SKILL.md) and the dispatcher read to choose the
next child. The human page is [README.md](README.md); `plan.json`, the file
you edit, is described in [references/plan-schema.md](references/plan-schema.md).

Without it, an epic's children start in no known order, a dependency lives in
prose a reader cannot check, and a blocker in the tracker can disagree with
the plan without anyone noticing.

### Paths and working directory

`${CLAUDE_SKILL_DIR}` below stands for the absolute path of the directory
containing this `SKILL.md`. Claude Code fills it in. In any other harness,
replace it with that path yourself before running a command: a shell would
expand the unset variable to an empty string. Sibling skills are reached the
same way. `do-item tracker` names a script of the
[standalone harness](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md#standalone-harness),
which the plugin's launcher runs as the commands below do.

Run every command from the root of the repository the epic belongs to; the
scripts find the repository, its tracker and its configuration from the working
directory. Quote an issue key on a command line (`"#12"`): an unquoted `#`
starts a shell comment. A key is `ENG-12` on Linear and Jira, `#12` on GitHub
Issues; the scripts also read a bare `12` or an issue's web address as `#12`.

A `skill …` command runs in the
[standalone harness](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md);
exit `4` with a message from the launcher means that the harness is not
installed or not verified, and nothing ran: report it, with the remedy it names.

Before each write to the tracker the harness proves again that no hub manages
the repository. `authority-unverified` means that this write was not sent:
stop, report what was written before it, and do not send it another way.

## What is mechanical and what is judgment

| Mechanical: `skill plan-epic plan-epic` | Judgment: you, in this session |
| --- | --- |
| Read the epic and its children, and fail closed on a listing it could not read to the end | Which children are obsolete, duplicates or already done |
| Lint: cycles, stale, outside or reversed blockers, missing sizes, a size over the pull-request budget, a plan out of date or old | Which order between two children is real, and in which direction |
| Priorities from the rule below | Lanes, batch opportunities, the one-line intent |
| Render the section, its step table and its dated stamp | A priority that departs from the rule, with its reason |
| Compare plan and tracker, list the changes, apply them, check them again | Showing the changes that need approval to a person |

What this skill does **not** own:

- Filing or splitting issues: [`/jig:file-issue`](../file-issue/SKILL.md). A
  gap you find is reported, never filed silently.
- Doing a child: [`/jig:do-item`](../do-item/SKILL.md), or several small ones
  in one pull request, [`/jig:work-batch`](../work-batch/SKILL.md).
- Performing an operator step, accepting the epic or closing it: the epic
  closes on an [acceptance verdict](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), as `/jig:do-item` checks.
- Ranking work items against each other. This skill ranks only the children
  of one epic, and, with `sweep`, epics by plan health.

## Settings and fixed names

Nothing is configured per run; every value is read from the repository's
`.config/jig.yaml` by the scripts ([CONFIGURATION.md](../../CONFIGURATION.md)):

| Setting | Meaning |
| --- | --- |
| `issue_tracker.*` | Which tracker, its team or repository, its states and labels |
| `issue_tracker.labels.epic`, `.hitl`, `.manual_ops` | The epic label, the human-in-the-loop flag (its `<hitl>:<stakeholder>` facets count too) and the manual-operations flag: `bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" skill do-item tracker labels` prints them |
| `do_item.execution_plan_block` | The block's name, `execution-plan-v1` by default |
| `plan_epic.ops_check_command` | The optional ops check ([below](#the-ops-check)) |
| `plan_epic.max_plan_age_days` | Days after which `lint` calls a plan old; 30 by default |
| `plan_epic.scope.candidates` | `propose` (default) accepts a `moves` entry; `report` only lists candidates and refuses every move |
| `plan_epic.scope.destination` | `follow_up_epic` (default) or `backlog`: where a moved child goes |
| `plan_epic.scope.signs` | `both` (default), `priority_rule`, `outside_work` or `none`: which mechanical signs make a child a candidate |
| `plan_epic.scope.follow_up_type` | `chosen` (default), or a mapping of the original epic's type to a new follow-up epic's type |

The area label prefix and each area's tracker labels come from the
[change-area catalog](../change-areas/SKILL.md), not from this skill. Sizes
are the size facet's values (`xs`, `small`, `medium`, `large`, `xl`), weighing
1, 2, 4, 8 and 16 on the critical path.

## The priority rule

One rule for every epic, so priorities mean the same thing across a sweep:

1. An open child on the **critical path** (the size-weighted longest chain)
   takes the **epic's priority**.
2. Every other open child sits **one step below** it (never below Low).
3. A **reasoned override** in `plan.json` replaces 1 and 2 for that child.
4. A **blocker is never less urgent than anything it blocks**: applied after
   the overrides, so an override cannot re-create an inversion.

The rendered plan records an override's requested value and reason. The live
priority can be more urgent after blocker propagation; change the requested
value in the next plan, not by editing the live priority alone. An epic with no
priority is an error: set `epicPriority` in the plan. Priorities are written
through the priority facet's store, wherever the tracker keeps it.

## Plans are parallel by default

Children run in parallel unless something real orders them. Add an edge only
for:

- a **dependency**: one child needs what another delivers; or
- a **severe overlap**: both change the same mutable data or operator state,
  both touch an area the change-area catalog marks `serialize`, or both
  rewrite the same structure.

Two children that touch some of the same files get **no edge**: the
dispatcher weighs that overlap against waiting. A lane (a group of related
children, named for the reader) orders nothing by itself.

Every `dependency` edge is first a native `blocks` relation in the tracker,
written before anything is rendered; `apply` reads the relations back and the
section's block carries those dependency edges and the plan's conflict edges
([ADR-0015](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0015-relationships-live-in-the-tracker.md)).
A `conflict` edge has no native form: it is never written as a relation and
lives in `plan.json` and the block only, as do lanes, human gates and each
edge's reason. A relation a person changed by hand makes the plan stale, and
the next run treats that as judgment; a live `blocks` over a pair the plan
holds as a conflict is a relation the plan does not hold, so removing it is an
approval row.

## Workflow

Scratch files live in `.context/plan-epic/<stem>/`, where `<stem>` is the key
as a file name: `ENG-12`, or `issue-12` for `#12`. The commands below write
`ENG-12`; use the epic's own key and stem. `snapshot` creates the directory.

### 1. Snapshot and lint

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill plan-epic plan-epic snapshot "ENG-12" --out ".context/plan-epic/ENG-12/snapshot.json"
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill plan-epic plan-epic lint --snapshot ".context/plan-epic/ENG-12/snapshot.json"
```

`snapshot` reads the epic, every child and each child's relations in both
directions, also to issues outside the epic. Read every finding. An `error`
(a cycle) blocks planning and exits 13; fix or plan around it. If lint reports
`epic-no-priority`, continue to step 3 and set `epicPriority`. With fewer than
two children, or an epic that is really one unit of work, stop and decompose
it with `/jig:file-issue plan <EPIC>` first, unless the sole child carries an
edge to an issue outside the epic. The filing skill does not write that
blocker; this skill does, so continue through steps 2 to 5 in that case
(`too-few-children` stays a warning and does not block).

### 2. Read before you judge

For the epic and **every open child**, read the description and the comments
(`bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" skill do-item get_issue "<KEY>"` and
`bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" skill do-item list_comments "<KEY>"`): scope
often moved into a comment. Read each outside-epic blocker the lint names too.
A title and labels are not enough to call anything a duplicate or obsolete,
or to find a dependency or an overlap.

### 3. Judgment pass

Start from the skeleton, which keeps every live blocker and recovers the last
rendered plan's intent, lanes, edge reasons, batches and notes:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill plan-epic plan-epic init-plan --snapshot ".context/plan-epic/ENG-12/snapshot.json" --out ".context/plan-epic/ENG-12/plan.json"
```

It writes the skeleton to `plan.json`; edit that file. When the last render was
holding a child back for an edge, a priority or a move still awaiting approval,
the skeleton cannot carry that change: a child added after planning is placed
again (held), and `init-plan --out` prints a `NOTE:` line for each, so give the
change again if it still applies. The notes are printed, never written into
`plan.json`.

For an epic filed but never planned, first read the filing handoff comments:
[references/filing-handoff.md](references/filing-handoff.md) says how they map
into `plan.json` and when `init-plan` must not run over them. Then edit
`plan.json` ([schema](references/plan-schema.md)):

- **Closures.** `done` when the outcome already shipped: check the default
  branch's history for the key and the code the child describes, not its label.
  `duplicate` when another issue carries the same scope (name `duplicateOf`;
  search open issues of the same area). `canceled` when superseded or no longer
  wanted: say by what. A child waiting on an operator step is closed only on a
  positive ops check ([below](#the-ops-check)).
- **Edges.** `from` lands before `to`. A `dependency` has an inherent direction
  (the interface needs the API). A `conflict` for a severe overlap has none:
  give the tie-break in its reason ("smaller change first"). Include blockers
  **outside the epic** where one is real: another epic's contract, a shared
  migration, a decision. Every reason is concrete. Ordinary file overlap gets
  no edge. A `conflict` is precedence in the plan and its block but never a
  native relation. For a conflict whose predecessor carries the
  manual-operations label, record the complete `conflictSurfaceKinds` and,
  when repository files are involved, the overlapping `conflictFiles`; a
  repository-file-only conflict ends when the predecessor's pull request
  merges, not when its operator step finishes (a predecessor outside the epic
  needs `manualOpsPredecessor: true`, set only after checking its label).
- **Lanes.** One lane per conflict surface; every open child in exactly one.
  Membership alone wires nothing: serialize a pair inside a lane with a
  `conflict` edge only when it truly must not run concurrently.
- **Batches.** Run
  `bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill work-batch candidates "<EPIC>" --format json`
  and record the coherent groups it proposes; `/jig:work-batch`'s solo-only
  exclusions stay authoritative. They are advisory: it recomputes its proposal
  at pickup.
- **Overrides** only with a reason the rule cannot see (a customer date, an
  outside deadline). **Notes** for gaps: missing work the outcome needs, a
  child to split, a nested epic. **Intent**: one line saying what the sequence
  achieves. **Critical-path rationale**: one line saying why that chain
  controls delivery, when it has at least two children (`init-plan` writes a
  `TODO` that `propose` refuses until replaced).
- **Human gates.** A child carrying the human-in-the-loop label (or one of its
  `<label>:<stakeholder>` facets) is always a human gate, a step that waits on a
  person before an agent starts it. Add a reasoned `gates[]` entry for an
  unlabelled child that needs a checkpoint; it cannot cancel the label. The
  graph draws gates as hexagons and `/jig:do-item` honours them at pickup.
- **Children added after planning.** `init-plan` lists them in `placed` with
  `assessed: false` and gives each one that no live blocker ties to a sibling a
  lane of its own with no edge. The section holds an unassessed child as a human
  gate, so read it (description and comments) against its open siblings: give it
  an edge only for a real dependency or severe overlap, then set `assessed` to
  `true`. An edge for a placed child and its rule priority wait for the
  approval. Never write the hold into `gates`.
- **Moves.** `lint` and `propose` list a not-started child that carries a
  mechanical sign (its priority is below the rule's baseline, or it waits on an
  unfinished issue outside the epic). A sign is evidence, never proof: move a
  child only when the epic's stated goal and acceptance criteria are met without
  it, and when a criterion still needs its deliverable, revise the criterion
  with the person instead. Add a `moves` entry with the sign, a reason and
  `to` ([schema](references/plan-schema.md#moving-work-out-moves)), and drop the
  child from lanes, edges, overrides and batches. Never propose a child that has
  started (state, claim or open pull request). A move is an approval row
  whatever `plan_epic.scope` says. A new follow-up epic is filed unassigned and
  without a priority: a person sets its priority and decides when it starts, since
  ranking grants no authority to start.

### 4. Propose

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill plan-epic plan-epic propose --snapshot ".context/plan-epic/ENG-12/snapshot.json" --plan ".context/plan-epic/ENG-12/plan.json"
```

It refuses a plan that does not fit the snapshot (an unlaned child, a cycle, an
edge onto a closing issue, a leftover `TODO`) and lists every problem at once.
Its output is the changeset, in two parts:

- **Applies on its own**: writing a planned `dependency` edge as a `blocks`
  relation, removing a blocker whose source was canceled, and rendering this
  skill's own plan section.
- **Needs approval**: every closure, every priority change, every move out of
  the epic, an edge for a child added after planning, removing a live
  blocker the plan dropped (or holds only as a conflict), and replacing a plan
  section this skill did not write (its old text is shown).

It also names each child added after planning (assessed or not, alone in its
lane with no edge or not) and the scope candidates, in text and with
`--format json`.

### 5. Apply: mechanical now, the rest on one approval

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill plan-epic plan-epic apply "ENG-12" --plan ".context/plan-epic/ENG-12/plan.json"
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill plan-epic plan-epic apply "ENG-12" --plan ".context/plan-epic/ENG-12/plan.json" --approve <digest>
```

The first writes the automatic rows only; the second runs after the person
approves the digest `propose` printed. When every row awaiting approval is an
edge or priority for a child added after planning, or a move, the first run also
writes the section without those rows and holds every child they touch as a
human gate; the approved run writes the full section. With any other row
awaiting approval, no section is written before the approval.

Show the person the **Needs approval** table and ask once, with
`AskUserQuestion` under Claude Code where the session can use it: approve all,
or amend. In any interactive harness where it cannot (another harness, or a
permission mode that denies the tool), ask a plain-text numbered question and
end the turn (one numbered line per option, the recommended one first and
marked as the default where there is one, which the reply `default` takes).
Write the table's text by the
[writing rules for text that asks a human to decide](../decide/references/human-call-elaboration.md#writing-rules-for-text-that-asks-a-human-to-decide).
**Declining a row means amending `plan.json`** (keep the edge, drop the
closure, add an override) and proposing again, never a partial apply: that
would leave the section describing a state the tracker does not have.

`apply` reads the tracker again before it writes. It writes in a fixed order
(relations, then priorities, then closures, the epic's description last), and
before each write reads what that write touches and compares it with the
snapshot the approval was for; after it, it reads the target back. A
difference its own write does not explain stops the run: nothing further is
written, and it reports what it wrote and what is left; a row whose write
landed but whose read-back failed is listed as written, unverified, in the
report and the audit comment. Before the epic's description is written, `apply`
also reads the epic itself and its children again and stops if either moved.
A `--approve` digest
that no longer matches (the epic or the plan moved) exits `3` and writes
nothing. The section is written only once nothing awaits approval, and only
over relations it has read back. Afterwards `apply` checks the result: if the
tracker saved the rendered section in a form whose canonical hash does not match
the stamp just written, `apply` stops with exit `15` (listing the section as
written, unverified, and attempting one audit comment; if that comment also
fails to post, it prints a warning and still exits `15`) instead of leaving
residue for a retry loop; any other residue exits `4`. A run stopped halfway is
safe to repeat, because every row is recomputed from the tracker.

An approved move is written in an order a rerun
completes without filing twice: before the run's first write it checks every
moved child has not started (state, claim, open pull request; an answer it
cannot read refuses the run), then records the move on the epic, finds or files
the follow-up epic and records its key, links `related`, and reparents last,
after one more check (a refusal there withdraws the record with a marked
comment). A move stopped partway is finished by running `propose` and `apply`
again: apply reads the epic as it is, and an approval whose digest no longer
matches writes nothing (exit `3`), so a fresh proposal and approval follow.

Each run that writes leaves one audit comment on
the epic, and each closure leaves its reason on the closed issue. If that
comment fails to post, `apply` prints a warning and exits `14` unless a stop
error or residue takes precedence (for example, a render mismatch exits `15`,
residue or another partial failure exits `4`, drift exits `3`, and a tracker
failure exits `5` to `12`): it will not be retried, so post the printed row
list on the epic by hand.

### 6. Report

State what changed (rows applied, by kind), what awaits approval, the notes you
recorded, and any gap that needs `/jig:file-issue`. Name each child you placed
in a lane of its own with no edge, with whether you assessed it, so a person can
give it one, and each move you proposed with its sign.

## A dispatched pass

The dispatcher never starts this skill by itself; a person runs it, or a
dispatched pickup of an issue whose work is planning an epic does. A dispatched
pass stops on its approval rows as any dispatched pass stops on a decision
([Dispatched passes](../do-item/SKILL.md#dispatched-passes)): the rows that
apply on their own are applied, and the rest is one parked decision that names
the digest, with the options "approve as shown" and "amend".

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill plan-epic plan-epic decision --snapshot ".context/plan-epic/ENG-12/snapshot.json" --plan ".context/plan-epic/ENG-12/plan.json" --out ".context/plan-epic/ENG-12/decision.json"
```

It writes the `parked-decision/v1` record (class `human-decision`; `--attempt 2`
below) and exits `2` when no row needs approval. Give it to the pass's decision
channel, never apply an approval row without a person's answer, and end with the
`Question:` line the prompt describes. The pass started on an "approve" answer
runs `apply --approve <digest>`, which writes nothing and exits `3` when the epic
moved since. On that first mismatch, propose again and park the new rows (a new
digest) the same way. On a second mismatch, park with `--attempt 2`: it frames
the epic as moving too fast to plan unattended and asks a person to run the
planner, or to hold it. Do not propose a third time.

## The ops check

Jig keeps no ledger of operator steps. A repository that has one declares
`plan_epic.ops_check_command`. The command runs without a shell, receives the
child's key as its one argument, runs for at most 60 seconds, and prints one
JSON line, `{"complete": true, "evidence": "<text>"}` or `{"complete": false,
"evidence": "<text>"}`. Only `complete: true` with evidence lets the planner
propose a closure of a child waiting on an operator step, as an approval row.
Any other answer (`false`, an empty or malformed line, a non-zero exit, a
timeout) keeps the child open and is reported by `lint`. With no command, the
planner never closes such a child. The post-merge move to `done` asks the same
command only when the issue's own evidence shows a step is owed: its
`issue_tracker.labels.manual_ops` label, an unticked box under its
`Operator Checklist` or `Manual Steps` heading, or labels or a description
the tracker did not show.
An issue that owes no such step closes without asking the command; one that
owes a step waits in `ops_pending` unless the check answers complete with
evidence.

## Sweep

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill plan-epic plan-epic sweep --maxPlanAgeDays 30 --format json
```

`sweep` ranks every open epic of the repository's tracker scope by plan health,
worst first: no plan, a stale or old plan, then lint findings by severity. It
reads the open issues carrying the epic label through the tracker, then a
snapshot of each epic, with many epics, children and relations per request, and
writes nothing. It fails closed: a tracker that does not
answer, a listing it could not read to the end, a duplicate epic, or an epic
label that does not exist refuses rather than ranking a partial population.

## Exit codes

| Exit | Meaning |
| --- | --- |
| `0` | Done |
| `1` | Any other failure |
| `2` | Usage, or a `plan.json` that is malformed, does not fit the epic, or would wire a blocker onto a finished issue |
| `3` | Drift: the approval digest or the tracker no longer matches what was proposed (a child added, a priority changed, a child of a move has started); nothing further was written after the mismatch |
| `4` | `apply` stopped partway, or left residue: the report says what was written and what is left |
| `5` to `12` | A failed call to the tracker, with the failure class passed through unchanged ([Tracker operations](../do-item/SKILL.md#tracker-operations); `12` is local contention, which the table there does not list) |
| `13` | `lint` found a blocking (`error`) finding |
| `14` | `apply`'s rows landed with no stop error or residue, but the audit comment failed to post |
| `15` | The tracker changed the rendered plan section on save so its read-back did not match what was written; do not retry blindly (takes precedence over `14` when the audit comment also fails to post; the warning is still printed) |

A tracker failure (`5` to `12`) from `apply` may follow rows that already
landed: the report lists the rows applied, and those written but not verified,
before the failure. Read the tracker, or run the planner again, before
retrying.

## In the delivery loop

This is the **plan the epic** stage ([LIFECYCLE.md](https://github.com/jig-harness/jig/blob/main/docs/LIFECYCLE.md)).
Upstream, [`/jig:file-issue`](../file-issue/SKILL.md) files the epic and its
sub-issues. Downstream, `/jig:do-item`, `/jig:work-batch` and the dispatcher
pick children up in the order the relations and the block allow. Return here
whenever the epic's shape moves: a child added, closed or resized, a blocker
added or removed, a human gate changed.

The `sync-plan-blocks` operation of `/jig:do-item`'s tracker script stays for plans this skill did not write. On a
plan with this skill's stamp (`plan-epic:v2 …` at the end of the section), do
not run it: a relation a person removed is re-planned here, since
`sync-plan-blocks` would write the plan's edge back.

## References

- [`references/plan-schema.md`](references/plan-schema.md): read when writing or
  reviewing `plan.json`, and for why each rule is what it is.
- [`references/filing-handoff.md`](references/filing-handoff.md): read when the
  epic was filed with `## Filing inputs (plan-epic)` or `## Plan inputs
  (plan-epic)` comments, or has children but no rendered plan yet.
- `skill plan-epic plan-epic`: the command line; its [source](https://github.com/jig-harness/jig/tree/main/packages/harness/src/skills/plan-epic): the tracker reads,
  graph, priority rule, lint, renderer, changeset and apply.
