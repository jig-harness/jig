# M9 — Tasks & memory

**What problem this solves.** Two everyday things quietly rot a delivery
process. First, a task tracker that is *just a list* does not drive anything:
labels accumulate as decoration (a folksonomy — tags people add by habit that
mean whatever the reader guesses), so "this touches a database migration" or
"this needs a human to merge" is a note someone might notice, not a step that
reliably happens. Second, an agent's knowledge **evaporates between sessions**:
the plan it built, the gotcha it hit, the decision it made all vanish when the
window closes, so the next session — or the next agent — starts cold and repeats
the work or the mistake. This module makes the tracker *drive* process (labels
that fire gates) and gives agent knowledge a place to live (a tiered memory with
a promotion path), plus reusable **phase formulas** so recurring multi-phase
work can't skip a required step on the way to done.

A third problem shows up once a tracker drives agents at volume: the rules
for *closing* and *filing* work decide whether the board stays readable. An
epic that closes only when it has no open children never closes, because
review follow-ups keep arriving as children, so open epics pile up while
almost none close. Follow-ups filed without a priority sink into a pool
nobody can rank. This module states the work-item rules that keep both
honest.

## Invariant

> Issues carry a **mandatory label taxonomy** — a closed set of types and
> statuses, plus **[flag labels](../../GLOSSARY.md) that each fire a process**
> (a migration flag fires a migration review; an API-change flag fires the
> contract gates; a `manual-ops` flag blocks *done* until an operator checklist
> is complete; a `security-sensitive` flag fires a security review; a `hitl`
> flag revokes autonomous execution/merge). A label that fires nothing is not
> allowed. Work is tiered **what** (the tracker, which holds all work state) /
> **how** (persistent agent memory about the code) / **in-session** (the task
> list and worktree scratch). What tools share across the worktrees of one
> machine lives in a **machine-local store** outside every worktree, which
> holds no work state the tracker lacks, so deleting it costs a rebuild and
> no decision. A
> durable lesson is **promoted** from private memory into git-tracked shared
> memory through a review point. Recurring multi-phase work runs a **formula**
> whose **required phases must be recorded before the item may close** (staging
> verification before production, say).
>
> Work items follow these rules. An **epic closes on an accepted verdict**,
> which rejects only a main promise that does not work, or on a recorded human
> waiver, never on its count of open children. Deferred findings enter the backlog in batches
> linked to their origin, never as children that enlarge its scope. A **flag that fires a gate goes on the item that
> ships the change**, never on its container. **Labels carry durable
> classification only**, never mutable operational state. Every issue is
> filed **with its type, priority, size and category already set**: the
> priority from one shared severity mapping, the category chosen and checked
> against one category list, and the check made inside the tracker write
> itself. **Every copy of the taxonomy's key sets is checked** for
> exact equality with its source. **Prioritization is computed**: the ranked
> shortlist is reproducible from a tracker snapshot and a committed weights
> file. A person picks from it, or opts the host in to have the dispatcher
> start work in its order.

Everything below is that one tool-independent statement made mechanical;
concrete per-tracker, per-runtime wiring lives in [mappings.md](mappings.md).

## Core pieces

1. **Flag labels as process triggers, not folksonomy** — the label set is a
   validated [SSoT](../../GLOSSARY.md) ([`label-taxonomy.yaml`](templates/label-taxonomy.yaml))
   with a closed `types` list, a closed `statuses` list, and `flags` where every
   entry declares what it **fires**. A flag with no trigger is decoration, and
   the [label-taxonomy lint](../../packages/harness/src/skills/file-issue/check-label-taxonomy.ts) rejects it. Other closed families sit beside
   them: a [label group](../../GLOSSARY.md) (one size per issue), and a
   [label category](../../GLOSSARY.md) of prefixed labels (`area:billing`),
   which may require an umbrella label so a [facet](../../GLOSSARY.md) never
   appears alone. The [label validator](../../packages/harness/src/skills/file-issue/validate-labels.ts) checks each issue's labels
   against the file before the issue is written. Many
   flags are *derivable* rather than hand-applied: if a change touches a
   migration path in the [M3](../M3-change-area-catalog/) change-area catalog,
   the migration flag can be set automatically.
2. **The three memory tiers** — *what* lives in the tracker (team-visible units
   with the taxonomy, plus each item's tactical plan, decisions and handoffs),
   *how* lives in persistent agent memory (durable knowledge about the code,
   private first and promoted into git-tracked docs), and *in-session* is the
   task list and worktree scratch an agent keeps for one focused stretch.
   Putting a lasting decision in the ephemeral tier is how knowledge
   evaporates; parking a handoff in worktree scratch hides it from every other
   worktree; a second store for work state beside the tracker drifts from
   it. What tools share across the worktrees of one machine (locks, leases,
   a review loop's records, a working copy of a brief) lives in a
   **machine-local store** outside every worktree: not a fourth tier,
   because it must hold no work state the tracker lacks, so that losing it
   costs a rebuild and no decision. The
   tiers, the machine-local store and the handoff format are spelled out in
   [`MEMORY-TIERS.md`](templates/MEMORY-TIERS.md).
3. **Memory promotion** — private, per-session agent memory becomes reliable for
   the whole team only when a durable lesson is **promoted** into git-tracked
   shared memory through a review point (never an automatic dump). This is the
   [HITL](../../GLOSSARY.md) memory-promotion flow shared with
   [M8 — Learning loop](../M8-learning-loop/), which pairs it with session
   reflection: M9 owns *where* memory lives, M8 owns the *promote/reflect loop*.
4. **Phase formulas with REQUIRED gates** — a [`phase-formula.yaml`](templates/phase-formula.yaml)
   encodes the phases a *class* of recurring work must pass and marks which are
   `required: true`. The [required-phases gate](reference/required-phases/)
   refuses to let an item reach a done state with a required phase unrecorded —
   the same validate-then-gate shape as [M8](../M8-learning-loop/)'s corpus,
   applied to a work item's lifecycle.
5. **Epic / issue templates carrying the taxonomy** — copyable, tool-independent
   [`ISSUE-TEMPLATES.md`](templates/ISSUE-TEMPLATES.md) skeletons for an epic and
   a sub-issue, each stating its type, status, flags, priority and category,
   a tactical execution plan, and epic↔sub-issue links both ways, so a reader
   landing on either reaches the whole picture.

## Work-item rules

The rules below govern how items are filed, labelled and closed.

### An epic closes on an accepted verdict

An [epic](../../GLOSSARY.md) closes when its newest
[acceptance verdict](../../GLOSSARY.md) accepts it, or when a person records a
[waiver](../../GLOSSARY.md) on the epic. The verdict reads the delivered work
against the *designed scope* (the goal and its acceptance criteria) and
rejects only when the epic's [main promise](../../GLOSSARY.md#main-promise)
does not work. That is a judgment, not a countable fact, so the count of open
children never decides closure. That count fails both ways: review follow-ups
keep arriving as children, so an epic that waits for zero open children never
closes; and sub-issues marked done whose code never landed would let an epic
close on a count that looks complete.

- Everything short of a broken main promise closes with the epic and is
  tracked outside it. A serious defect that leaves the main promise working
  is its own high-priority bug. Smaller gaps, partly met criteria and missing
  proof are bundled into a few follow-up issues, not one per remark. An epic
  held open for each of them never closes, and its gaps are never ranked
  against other work.
- The verdict still says plainly what is unmet or unproven. A lower bar for
  closing changes what blocks, not what is reported.
- A waiver answers "nobody ran the review", never "the review said no": it
  cannot override a rejecting verdict. An accepting verdict that a later
  rejection superseded does not count either.
- Deferred findings go to the backlog with a priority and category, linked
  to the originating issue and its epic by the tracker's native `related`
  relations, never as their children. Batch them by pull request and issue
  type on every tracker: one open follow-up per key, with the highest
  priority and the union of its findings' areas as its category. A later
  finding for that key appends to the open issue.
- Other work found while the epic is under way stays in it only when the
  designed scope needs it. This covers a child added after planning, and a
  planned child that turns out to be a refinement or waits on work outside
  the plan. A child that is not needed, not yet started, moves to a
  [follow-up epic](../../GLOSSARY.md) linked to the epic by a native
  `related` relation. The move is recorded on the original epic with a
  comment naming the child and its destination, so the acceptance review
  sees what left. The planner proposes the move as a change that needs a
  person's approval; without a planner, the person who adds the child, or
  the planning session that splits work into the epic, proposes it. A
  person approves it, and only a child that has not started is moved.
  Scope never grows silently: a child joins an epic under way only through
  an act a person sees. How strictly the planner proposes moves is each
  repository's setting; the approval is not
  ([ADR-0031](../../docs/adr/ADR-0031-an-epic-keeps-only-the-work-its-designed-scope-needs.md)).
- At closure, the epic hands off its [tails](../../GLOSSARY.md): open
  children it was never scoped to finish, such as a legal sign-off, an
  operator step, review debt or a person-only check (plain `hitl` or
  `ops-pending`). Each tail is linked back to the epic and given a
  comment naming where it came from, and only then unparented and moved to
  the standing destination for its kind. The flag it carries, the link and
  the comment are what make the unparenting safe: the item still shows where
  it came from.
- An open child that is ordinary scope keeps the epic open only when it is
  the main promise unbuilt. Otherwise the accepting verdict names it, and at
  closure, on the person's confirmation, it moves out like a tail, linked
  back; one already started keeps its state. Without a verdict nobody has
  judged that, so a waiver does not close over an open ordinary child.
- Person-only checks move to one standing [person-checks list](../../GLOSSARY.md).
  An epic that itself owes an operator step files the step on that list and
  closes; the step remains owed there. The destination is named by
  `issue_tracker.person_checks` in Jig's configuration.
- The pull request that finishes the epic's designed scope removes its
  entry from the active plan and public roadmap where listed. Released
  history records what changed.

### Gate flags go on the shipping item

A flag that fires a gate goes on the work item whose change ships, the
sub-issue whose pull request carries the migration, never on the epic that
contains it. On the epic, the gate fires for every child or for none; on the
child, it fires exactly where the change is. A tracker may mark the container
with an `epic` flag while retaining its work type, or with a native `Epic`
issue type that needs no separate work kind. Each flag in the
[taxonomy](templates/label-taxonomy.yaml) declares its `scope`
(`shipping-item` or `container`) so this rule is checkable per flag.

### Labels carry durable classification only

A label records a fact about the item that stays true: what kind of work it
is, which process it fires. It never records operational state that changes
while the item lives.

- "This change will need an out-of-tree step" is a flag. "That step is
  pending now" is state, and belongs in the tracker's status or an
  operations ledger. Reading the first as the second makes every later sweep
  re-triage the same items.
- Who can perform a step and who must approve it are separate facts. "Only a
  person can do this" is durable and can be a label; "a person has to approve
  this in production" changes as approvals are granted, so it is ledger
  state, not a label.
- Flags stay on after the step is done: they record that the item owed one.

### Priority and category at birth

Every path that files an issue (a person, a review's deferral, a scheduled
check, an agent) sets its type, its priority, its size and its category when
it files it. The type and the size are [issue facets](../../GLOSSARY.md)
beside the priority: a value the tracker interface carries on every issue,
whichever field or label the tracker keeps it in. The
priority is derived from one shared [severity mapping](../../GLOSSARY.md),
and a finding whose severity is unknown files as medium: ranked in the
middle until someone reads it, never left unranked and never guessed low.
The category is a separate classification, since two findings of the same
severity can be a security issue and a performance one: the filing path takes
it from the finding and checks it against one category list, never derives it
from severity. A finding that came with no category is filed as an explicit
`unknown`, which the check accepts, rather than with a guessed one. That list
is kept beside the label taxonomy, not in it (the taxonomy's label
categories are label families, not this classification); where Jig's
tooling reads it is in
[mappings.md](mappings.md#issue-trackers--the-work-item-rules). Before
writing, the filing path validates the mandatory taxonomy (type and the other
required groups), and appends to an existing container when one fits instead
of filing a new one.
An issue filed without a priority is not "low priority"; it is unranked, and
an unranked pool cannot be worked in order.

The check is made in one place, inside the tracker write, so every path that
files through the tracker interface gets it, a new one included: an issue
with no type, no priority, or no size (an epic needs none, since its
children carry theirs) is refused before a request is sent, with a message
naming what it lacks. A filing that goes
around the interface (an issue form, a person in the tracker's own page) is
caught after it: every read of a pool lists an issue that lacks a facet as
a gap, rather than ranking it as if it had none to carry.

### Taxonomy copies are checked

Any copy of the taxonomy's key sets outside its source file (the type list a
configuration repeats, the label names a skill is configured with, a list in
a planning template) is checked for exact equality with the source. Exact,
not subset: a key added on one side only fails in both directions. A copy
nothing checks drifts the first time someone edits the source.

### Computed prioritization

The ranked shortlist of what to work on next is reproducible: the same
tracker snapshot and the same committed weights file give the same ranking. A
judgment layer may reorder it only with a stated reason per deviation; a
deviation that recurs is a weight to retune. A person picks from the
shortlist, or authorizes the host to start work in its order: that opt-in
(`priorities.enforce`) is the person's decision, it grants no power beyond the
ready pool dispatch already selects from, and weights of 0 take a lane out of
rotation.

## Maturity levels

- **Lite** — a documented issue taxonomy exists (types, statuses, and named
  flag labels), flag labels are named by convention, and a persistent-memory
  location is designated (by convention). Enforcement may be prose and habit.
- **Standard** — the taxonomy is a validated SSoT file and the
  [label-taxonomy lint](../../packages/harness/src/skills/file-issue/check-label-taxonomy.ts) runs mechanically; flag
  labels actually **fire gates** (a `has-migration` label triggers a required
  check, a `hitl` label is honoured), each declaring its scope so gate flags
  sit on the shipping item; epics close on an accepted verdict or a recorded
  waiver, never on a child count; every filing path sets priority and category
  at birth; and the memory-promotion path from private to git-tracked shared
  memory is documented.
- **Strict** — both gates run in [CI](../../GLOSSARY.md) with self-tests
  (mechanical); required-phase **formulas gate item closure** mechanically (an
  item cannot close with a required phase unrecorded); and the `hitl` flag
  mechanically **revokes autonomous execution/merge** (shared with
  [M7](../M7-pr-lifecycle-review/)).

## Adoption steps

1. Copy [`label-taxonomy.yaml`](templates/label-taxonomy.yaml); prune the types
   and statuses to what your tracker uses and declare, for each flag, the process
   it fires, which item carries it (`scope`) and when it applies
   (`apply_when`). Declare any other single-select family (a size, a
   repository) as a group and any prefixed family as a category, with the
   umbrella each facet `requires`. When several label choices qualify, use
   `requires_one_of` on a category or flag to require at least one of them
   alongside every label in `requires`. Add the [label-taxonomy lint](../../packages/harness/src/skills/file-issue/check-label-taxonomy.ts)
   as a CI gate so the taxonomy can't drift into folksonomy, check every
   copy of its key sets elsewhere against it, and have every filing path run
   the [label validator](../../packages/harness/src/skills/file-issue/validate-labels.ts) before it writes an issue.
2. Wire each flag to its process: point `has-migration` / `api-change` at your
   [M3](../M3-change-area-catalog/) required-checks projection, and the `hitl`
   flag at the same autonomy-revoking rule [M7](../M7-pr-lifecycle-review/) and
   [M0](../M0-instruction-architecture/) use (recipes in [mappings.md](mappings.md)).
3. Adopt [`ISSUE-TEMPLATES.md`](templates/ISSUE-TEMPLATES.md) as your tracker's
   epic and sub-issue templates so every issue carries the taxonomy, its
   priority and category, and a tactical plan.
4. Designate the three memory tiers with [`MEMORY-TIERS.md`](templates/MEMORY-TIERS.md):
   a git-tracked shared-memory home, the agent-runtime memory feature for the
   *how* tier, and the promotion step (kept HITL, wired with [M8](../M8-learning-loop/)).
5. Write the [work-item rules](#work-item-rules) into your instructions:
   the epic closure rule and where its tails go, and the one severity mapping
   every filing path derives priority from.
6. For any recurring multi-phase work, write a [`phase-formula.yaml`](templates/phase-formula.yaml)
   and add the [required-phases gate](reference/required-phases/) at close/merge
   so a required phase can't be skipped.

## Status

### Runnable form

Skills in Jig's [plugin](../../plugin/README.md) run parts of this
practice:

- [`do-item`](../../plugin/skills/do-item/SKILL.md) picks up a work item
  through a [tracker adapter](../../GLOSSARY.md) and honours its flag labels:
  `hitl` stops it before delegating and keeps the merge human, and
  `manual-ops` surfaces the operator checklist and parks the item until a
  person completes it. The [epic closure sweep](../../plugin/skills/do-item/README.md#the-epic-closure-sweep)
  proposes closure, records the person's waiver, and moves outstanding person
  checks and the epic's own operator steps to the configured standing list
  before closure. The label names and the tracker's state names are
  configuration (`issue_tracker.labels`, `issue_tracker.states` in the
  [configuration reference](../../plugin/CONFIGURATION.md#issue_tracker));
  the template's statuses are the same canonical states.
- The tracker interface
  ([`plugin/shared/tracker/`](../../plugin/shared/tracker/))
  checks every issue filed through it for a type, a priority and a size,
  and refuses one that lacks any, naming what is missing. `work-batch`
  lists a pool's issue that lacks a priority or a size as a labelling gap,
  and the dispatcher's tick record lists the assigned items that lack one.
- [`file-issue`](../../plugin/skills/file-issue/README.md)'s weekly sweep
  (`check-fields.ts check`) catches an issue filed around that check, by an
  issue form or by hand: it moves each one not yet started back to triage
  with a comment naming what it lacks, and lists the started ones. Its move
  (`check-fields.ts move`) carries a repository's facets from one store to
  another, labels to the tracker's own fields or back, with a record that
  undoes it. Run on each new issue (`check --issue`), the same check also
  asks for a label of every group and category the taxonomy requires, so an
  incomplete issue is caught when it is opened rather than a week later.
- [`resolve-review-comments`](../../plugin/skills/resolve-review-comments/SKILL.md)
  batches deferred review findings into backlog issues on every tracker,
  linked to the originating issue and its epic, never parented to them,
  with their type, highest priority from the
  severity mapping (an unknown severity as medium), union of categories and
  size. It refuses a type outside the declared taxonomy or a missing
  mandatory label group, and appends to the open follow-up for the same pull
  request and type instead of filing another.
- [`drive-pr`](../../plugin/skills/drive-pr/SKILL.md)'s scoreboard
  (`fractal-metrics.ts`) reads the follow-up ledger through the tracker
  adapter and reports the share of open follow-ups that carry no priority.
- The [audit](../../plugin/skills/audit/README.md)'s configuration check
  compares the configured `issue_tracker.labels` and `review.taxonomy.types`
  with a repository's label taxonomy (`issue_tracker.taxonomy`, else a
  `label-taxonomy.yaml` it finds), so an audit run reports where
  those copies of the taxonomy have drifted from it.
- [`file-issue`](../../plugin/skills/file-issue/README.md) files and plans
  issues with a durable body, labels derived from the change's areas or its
  description, a duplicate search first, and every label set checked by the
  [label validator](../../packages/harness/src/skills/file-issue/validate-labels.ts) before it writes; it holds the
  [label-taxonomy lint](../../packages/harness/src/skills/file-issue/check-label-taxonomy.ts) too.
- [`promote-memory`](../../plugin/skills/promote-memory/SKILL.md) is the
  promotion step between the memory tiers, shared with
  [M8](../M8-learning-loop/).

### What the module provides

| Piece | What it is |
|-------|------------|
| [`templates/label-taxonomy.yaml`](templates/label-taxonomy.yaml) | A generic label taxonomy: closed types and statuses, flags that each declare what they fire, which item carries them and when they apply, and an example group and category |
| [`templates/ISSUE-TEMPLATES.md`](templates/ISSUE-TEMPLATES.md) | Tool-independent epic and sub-issue skeletons carrying the taxonomy, priority and category, and a tactical plan |
| [`templates/phase-formula.yaml`](templates/phase-formula.yaml) | The formula schema: a work class's phases, with the required ones marked |
| [`templates/MEMORY-TIERS.md`](templates/MEMORY-TIERS.md) | The what / how / in-session tiers and the private → promoted → git-tracked flow |
| [label-taxonomy lint](../../packages/harness/src/skills/file-issue/check-label-taxonomy.ts) | The taxonomy's invariants as a gate: closed lists, no flag that fires nothing, every flag scoped and conditioned, and every group, category and prerequisite well formed; with its self-test under `tools/packages/harness/file-issue/` |
| [label validator](../../packages/harness/src/skills/file-issue/validate-labels.ts) | One issue's labels against the taxonomy: one type, one label per group, every facet beside its umbrella, nothing undefined |
| [`reference/required-phases/`](reference/required-phases/) | The close-time gate: an item may not reach a done state with a required phase unrecorded |
| [`mappings.md`](mappings.md) | Issue trackers, persistent-memory homes, CI providers |
| [maturity criteria](../../plugin/skills/audit/criteria/M9-tasks-memory.yaml) | The criteria the [audit skill](../../plugin/skills/audit/README.md) scores |

The required-phases gate ships with a self-test and fixtures, and delegates to
the shared implementation in [`lib/module-gates.ts`](../../lib/module-gates.ts);
keep the module and `lib/` together when you vendor them. The label-taxonomy
lint and the label validator run in the standalone harness through the
`file-issue` skill. Both read the taxonomy with the vendored js-yaml build,
which rejects a repeated key.

### Left out by design

- **Real label names, trackers and memory tools.** A working repository's
  label names, its phase catalogue and its choice of tracker and memory store
  are its own content. The module provides the *shapes* (a flag fires a
  process; three memory tiers; a formula's required phases gate closure) with
  neutral labels and examples, and lists named trackers and memory stores in
  [mappings.md](mappings.md) as options, never requirements.
- **The promotion and reflection commands.** They belong with
  [M8](../M8-learning-loop/).
- **Tracker-to-gate automation.** It is per ecosystem and lives in
  [mappings.md](mappings.md).

### Future

The prioritization ranker runs in the dispatcher over a tracker snapshot,
the repository's priorities record and the host's weights file, and reports
its shortlist beside what the dispatcher starts. A host that opts in
(`priorities.enforce`) starts pickups in the shortlist's order. The
[`priorities` skill](../../plugin/skills/priorities/README.md) validates the
record and shows how a change moves the shortlist.
