---
title: "ADR-0031: An epic keeps only the work its designed scope needs"
type: adr
status: amended
description: "Work found while an epic is under way stays in it only when its designed scope needs it; the planner proposes moving the rest to a follow-up epic, a person approves, and each repository sets how strictly it applies this"
lifecycle: permanent
version: "1.1"
last_updated: 2026-12-27
owner: maintainers
decision_date: 2026-12-09
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0025-deferred-findings-stay-outside-epic-scope.md
  - docs/adr/ADR-0024-epic-children-are-admitted-in-parallel.md
  - docs/adr/ADR-0015-relationships-live-in-the-tracker.md
tags: [adr, epics, scope, planning, work-in-progress, configuration]
---

# ADR-0031: An epic keeps only the work its designed scope needs

**Status:** Amended · **Date:** 2026-12-09 · **Deciders:** Jig's maintainers

## Context

An [epic](../../GLOSSARY.md) closes when its *designed scope* is delivered
([M9](../../modules/M9-tasks-memory/README.md#an-epic-closes-on-an-accepted-verdict)).
Work under way reveals more work: a gap nobody saw at planning time, a
refinement, a better way to do a part already planned.
[ADR-0025](ADR-0025-deferred-findings-stay-outside-epic-scope.md) settled
this for one source, review findings: they go to the backlog, linked to
the epic, never as its children. Work from every other source can still
become a child: a person or a session files an issue under the epic
because it is related to it.

In a repository that uses Jig, this is what happened. A lot of work was
done, but epics grew while they were delivered and few of them closed.
Work in progress kept growing, and much of the effort went to lower-priority
children instead of the work that carried each epic's goal.

The forces:

- **An epic that grows does not close.** Each child that is related to
  the epic but not needed for its goal pushes closure further away. The
  next round of work reveals more of the same, so the epic never reaches a
  delivered state.
- **Open epics are work in progress.** Every open epic holds attention,
  plan space and dispatch capacity. Fewer open epics, each closing soon,
  deliver value sooner than many epics that are each nearly done.
- **Discovery is useful.** Gaps found during delivery are real work, often
  valuable. The question is where that work goes, not whether it is
  recorded.
- **Being related is not the same as being needed.** A child can share the
  epic's theme and files, but the epic's goal can still be met without it.
  A child can also wait on work outside the plan, such as another team's or
  another repository's work, or work nobody has filed yet. Then it holds
  the epic open for a reason the epic does not control.
- **Repositories adopt practices at different strengths.** A team starting
  with Jig may not yet state a goal for every epic, and needs a lighter
  form of the practice before the full one.
- **The dispatcher already holds unplanned children of a planned epic.**
  When an epic has an execution plan, a child the plan does not list waits
  on a need for a person until the epic is planned again or its plan is
  removed ([ADR-0024](ADR-0024-epic-children-are-admitted-in-parallel.md)),
  and a child already in progress that the plan does not list raises no
  need ([need classes](../../design/need-classes.md)). That wait is the
  point where a person can decide whether the new child belongs.

## Decision

**An epic's scope is its designed scope: the goal and the acceptance
criteria the epic states.** Work found while the epic is under way stays
in the epic only when the designed scope needs it. This applies to every
source of work: a child added after planning, and a planned child that
turns out to be a refinement or that now waits on outside work. Review
findings already follow ADR-0025, and this record applies its principle to
all discovered work.

### Rules every repository keeps

These are part of M9's practice and no setting changes them:

- **Scope does not grow silently.** A child joins an epic under way only
  through an act a person sees: an explicit filing under the epic, a split
  by a planning session, or an approved plan change. A review deferral
  never becomes a child (ADR-0025).
- **Only work not yet started is proposed for a move.** A child counts as
  not started only when its tracker state is a not-started one (not
  `in_progress`, `in_review`, `blocked` or another state the tracker port
  reports as started or parked after starting), it has no open pull request
  and no live claim on it. Anything else is already work in progress: moving
  it would not reduce work in progress, so neither the planner nor a
  planning session proposes it. A person may still decide to move one as
  their own explicit scope decision, recorded as any move is.
- **A person approves every move.** Moving a child out changes the epic's
  scope, so it is never done by a rule alone.
- **A move is recorded on the epic.** The epic's acceptance review judges
  delivery against the scope that remains, and can see what was moved out
  and where it went.

### What the planner does

The [epic planner](../../GLOSSARY.md) will propose each move as a change
that needs approval, with the sign that makes the child a candidate:

- the epic's goal and acceptance criteria are met without it (a judgment
  the planning session makes);
- its current tracker priority, after an approved override and after blocker
  promotion, is below the baseline the epic's priority rule gives its
  children (the epic's priority or one step below it, per
  [the epic planner](../../design/epic-planner.md)): it is not worth
  delaying the epic's closure for. A child promoted because it blocks
  other work is never a candidate on this sign;
- it waits on work outside the plan: another team's or repository's work,
  or work nobody has filed or planned. When an acceptance criterion still
  needs the child's deliverable, the move is not proposed unless the same
  approval also revises the goal or that criterion, so the acceptance review
  never judges against a deliverable that is owed and unassigned.

Arriving after planning is not itself a sign: a planned child, or one
ranked normally, is a candidate only through the signs above, and a late
prerequisite the scope needs stays.

A moved child goes to a [follow-up epic](../../GLOSSARY.md): a new one, or
an open one that already holds related work and is itself unassigned and
not started, so the child stays held there. The follow-up epic is linked
to the original with the tracker's native `related` relation and is never
its child ([ADR-0015](ADR-0015-relationships-live-in-the-tracker.md)). It
may have another type than the original. For example, the original
delivers a feature and its follow-up holds chores or quality work. A new one is
filed unassigned and in a not-started state. It enters the dispatcher's
ready pool only when a person assigns it or opts the host in, as
[M9](../../modules/M9-tasks-memory/README.md)'s computed prioritization
says: its priority puts it on the shortlist a person picks from, and ranking
alone grants no authority to start. So finishing the core of the original
epic does not start the follow-up automatically.

### What each repository sets

How strictly a repository applies the planner's side is its own
configuration, in a `plan_epic.scope` section of `.config/jig.yaml`. Jig's
own values are the defaults, so a repository that sets nothing gets the
full practice:

| Setting | Default (Jig's own) | Other values |
| --- | --- | --- |
| What the planner does with work an epic may not need | propose a move | only report it, for a team whose epics do not yet state a goal |
| Which signs make a child a candidate, beside the judgment | both: the priority rule and waiting on outside work | either one, or none |
| The type of a follow-up epic | chosen when it is filed | a fixed mapping from the original's type |

The rules every repository keeps are not settings. In particular, approval
of each move stays with a person in every repository.

### Where the dispatcher meets this

For an epic with an execution plan, a child added after planning waits
until the epic is planned again or its plan is removed, unless it is
already in progress, which raises no need. Planning it again is where the
planner proposes moving the child out. For an epic without a plan, the dispatcher
starts an added child like any other ready child. There, the person who
files the child under the epic makes the scope decision, so the rule that
scope does not grow silently applies to that filing.

## Alternatives considered

- **Keep every related child in the epic.** Rejected: an epic that holds
  all related work grows while it is delivered and does not close. This is
  the same failure ADR-0025 rejected for review findings, and the one seen
  in practice.
- **Move work out automatically by a rule.** Rejected: whether the designed
  scope needs a child is a judgment, not a countable fact. A priority or a
  blocker is a sign, not a proof. The person who owns the epic's goal
  decides.
- **One fixed policy for every repository.** Rejected: a team that does not
  yet state a goal for each epic cannot judge need against it, and would
  either skip the practice or keep a planner of its own. The settings let it
  adopt the practice in steps, while the rules every repository keeps stop
  silent growth from the start.
- **Let a repository parent discovered work to the epic when the work's
  domain fits.** Rejected: that is the silent growth this record exists to
  stop. Related work is linked with `related`, never parented.
- **Let a repository turn off approval of moves.** Not adopted: a move
  changes an epic's scope. This can be reconsidered once the planner has
  proposed enough moves to show which kinds a person always approves.

## Consequences

### Benefits

- Epics close when their designed scope is delivered, so the number of open
  epics stays low and each delivers its core value sooner.
- Effort goes to the work that carries each epic's goal. Lower-priority
  discovered work is ranked on its own instead of riding along with a
  higher-priority epic.
- Discovered work is kept and grouped, not hidden as children of an epic
  that was not planned to hold it.
- A person sees each move the planner proposes as one proposal with its
  reason, presented together with the others in one approval. A filing or a
  planning-session split is a scope change a person sees at that act.
- A repository can adopt the practice in steps without keeping its own
  planner.

### Costs

- The full practice needs every epic to state a goal and acceptance
  criteria. Without them the planner only reports candidates, whatever the
  settings say, since there is no scope to judge need against.
- The planner's approvals add proposals for a person to read. The planner
  shows them together, in one approval.
- Follow-up epics add issues to the tracker. Each is ranked like any other
  work, and one that never ranks high enough stays in the backlog.
- The settings are one more section to document, check and audit.

## Implementation

The [epic planner](../../design/epic-planner.md) will propose moves out of
an epic as changes that need approval, and read the `plan_epic.scope`
settings, in its build step 6 (keeping a plan current). The judgment of need
depends on epics that state a goal and acceptance criteria. M6's
acceptance stage judges delivery against them but does not require them; the
planner's build step 7 is where the requirement will be stated, and until
then the person who authors an epic supplies them.
[M9](../../modules/M9-tasks-memory/README.md#an-epic-closes-on-an-accepted-verdict)
states the rules every repository keeps, and the audit will score them.
Until the planner proposes moves, the person who adds a child to an epic
under way applies this rule, and so do the planning sessions
(`/jig:file-issue`, `/jig:orchestrate`) that split work into an epic. A
carve-out `/jig:file-issue` files standalone from a child of a planned
GitHub epic (linked `related` to the child and the epic, not parented) is
not a child; when the epic needs it, a person adds it through an act they
see, and the acceptance review reads the `related` link.
Recording this decision does not assert that any of these steps already
runs.

## Extraction (decisions-become-checks)

Not mechanically checkable as a text pattern. The repository has no
decision-rules catalog. When the planner proposes moves, its tests will
check that only a child not yet started is proposed, that apply rechecks the
evidence of work starting (state, claim and open pull request) and that a
stale approval for a child that has since started produces no move, that
every move waits for approval whatever the settings say, and that a moved
child is linked with `related` and not as a child. The configuration reader will refuse a
`plan_epic.scope` value outside the table above. Review checks that a
change which adds a child to an epic under way states why the epic's
designed scope needs it.

## Amendments

### 2026-12-25 · Acceptance rejects only a broken main promise (v1.1)

This record says an epic's designed scope is its goal and its acceptance
criteria, and that the acceptance review judges delivery against it. The
review was then applied as a bar that every criterion and every child had to
clear. An epic whose goal was met stayed open for a partly met criterion, a
missing proof or one open child, and an accepting verdict with follow-ups
closed nothing until a second review found nothing left. That brings back what
this record exists to stop: epics that are delivered and do not close.

The designed scope stays the goal and the criteria, and the review still reads
the delivered work against all of it. What changes is what blocks:

- **Only the [main promise](../../GLOSSARY.md#main-promise) blocks.** The
  review rejects an epic only when the outcome its goal states does not work:
  unbuilt, unmerged or broken. Built and not yet proven is not broken; the
  missing proof is a follow-up.
- **A serious defect that leaves the main promise working** becomes its own
  high-priority bug outside the epic. **Smaller gaps, partly met criteria and
  missing proof** are bundled into a few follow-up issues. Both are linked to
  the epic with `related` and never its children, as
  [ADR-0025](ADR-0025-deferred-findings-stay-outside-epic-scope.md) says of
  review findings.
- **An accepting verdict with follow-ups closes the epic**, on the same
  person's confirmation that moves out what is left. No second review runs.
- **An open ordinary child does not force a rejection** unless it is the main
  promise unbuilt. At closure it moves out of the epic, linked back.

**A person decides each proposal.** An epic closes on an accepting verdict only
when every bug, follow-up and gap sub-issue its report proposes, under any
heading a released report template lists work under, is either filed or declined
by that person. An older verdict may still be used under the same rule while it
matches the epic, with a new confirmation. One that proposes work without
naming it, or accepts with follow-ups without saying what they are, needs a
new review.

**The confirmation holds until each write.** The verdict and the confirmation
are read again before each write to a child, and together with the epic, its
children and, for a clean acceptance, its status pages before the epic is
moved to done. The standing list is read again before each write to it, and a
closed one stops the closure. After an interruption a repeat finds each comment
it wrote by a marker that names the confirmation, never by its text. A child
counts as moved only when it stands as the confirmation leaves it; a comment
announcing the move proves nothing. The tracker offers no lock. A change
between the last read of each thing and the write is not seen, and two runs at
once can write twice; this record promises no more.

Two rules above are narrowed for closure alone. "Only work not yet started is
proposed for a move" holds while an epic is under way, where moving started
work reduces nothing. At closure an accepting verdict may propose moving a
started child, which keeps its state. The rule that a move must also revise a
criterion that still needs the child is the planner's: at closure, the verdict
names the criterion as unmet and the child that holds it, so nothing is owed
and unassigned.

What does not change: a person approves every move and every closure, a
reviewer who did not deliver the epic judges it, a verdict binds the epic as
it stood when reviewed, a claim that something is met carries its evidence, a
rejecting or invalid verdict is never waived, and no epic closes on a count of
children. The verdict states plainly what is unmet or unproven. A lower bar
for closing changes what blocks, not what is reported.

**Cost.** An epic can close with an acceptance criterion unmet. The follow-up
that holds it is then ranked like any other work and may wait.
