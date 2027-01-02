# file-issue

Files tracker issues that a person or an agent can pick up weeks later, and
brings existing issues into the same shape. Its sweep finds the open issues
filed without a type, a priority or a size, and its move carries those
facets from one place in the tracker to another.

An issue filed by hand drifts in two ways. Its labels are picked from
memory: a facet goes on without the label it refines, two size labels end
up on one issue, a flag that should start a review lands on the epic
instead of the sub-issue whose pull request makes the change, so the review
never runs where the change is. And its body points at files and line
numbers that have moved by the time anyone reads it. This skill writes the
body to describe behaviour, chooses labels only from the repository's
[label taxonomy](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md),
checks them mechanically before anything is written, and looks for a
duplicate first.

It is the runnable form of
[M9 — Tasks & memory](https://github.com/jig-harness/jig/blob/main/modules/M9-tasks-memory/README.md),
and holds that module's label checks: the taxonomy lint and the label
validator. The agent's procedure is [SKILL.md](SKILL.md).

## Use it

```text
/jig:file-issue                     # file an issue from the conversation
/jig:file-issue Add CSV export      # the same, with a title to start from
/jig:file-issue plan ENG-123        # re-label, split or relate an existing issue
/jig:file-issue plan #123           # the same, on GitHub Issues
/jig:file-issue check               # list open issues missing a type, priority or size
/jig:file-issue move                # move type, priority and size to another store
```

Filing goes: read the taxonomy, read the discussion, ask only what is
missing, search the tracker for a duplicate, write the body, derive the
labels, propose sub-issues when the work splits, validate every label set,
show you the whole plan, and only after you accept it create the issues and
their relations. Planning reads the issue, its comments and its relations
and proposes a change the same way.

When `do-item` files a carve-out from a child of a planned GitHub epic,
the new issue is standalone. GitHub's native related links connect it to both
the originating child and the epic.

When you say who takes the work, filing uses the tracker script to move
the issue to a dispatcher pickup state and assign it to the factory
identity or a person the host serves. Linear leaves changes made in an
issue's first three minutes out of its history, so Jig waits before
assigning and checks who made the assignment. The filing report includes
the result and any retry time. Existing assignments are preserved.

The confirmation follows the repository's
[autonomy level](https://github.com/jig-harness/jig/blob/main/plugin/CONFIGURATION.md#autonomy).
Under `attended`, the default and every session a person runs unless they
chose otherwise, you see the plan first. Under `unattended`, which a drive's
pass reads where the repository allows it, a follow-up or reflection
escalation is filed without the
confirmation, and its body ends with a line saying which skill filed it,
from which pull request and why, so you can find it and close it. Planning
an existing issue always asks. A drive files a decided review deferral
directly at every level through the
[deferral protocol](../resolve-review-comments/references/deferral-protocol.md#who-decides-a-deferral).

Every tracker read and write goes through the
[do-item](https://github.com/jig-harness/jig/blob/main/plugin/skills/do-item/SKILL.md)
skill's tracker scripts, so the skill works with whichever tracker adapter
the repository configured.

Filing works the same where a hub manages the repository, with a narrower
draft: labels of the taxonomy on the default branch alone, none of them set by
hand only, no project, and a parent, blockers and related issues in the
same repository. Before the first filing there, list the labels that only a
person sets in
[`issue_tracker.by_hand_labels`](https://github.com/jig-harness/jig/blob/main/plugin/CONFIGURATION.md),
above all one that lets the hub pick work up. Until the list is on the default
branch, an issue takes no label. Nothing else is written there: an edit, a comment or a start
is refused, and a person starts the work with the hub's Dispatch. If a relation
could not be recorded, the issue stays filed and the message names what is
missing.

## Set it up

1. Write the repository's label taxonomy: start from
   [M9's template](https://github.com/jig-harness/jig/blob/main/modules/M9-tasks-memory/templates/label-taxonomy.yaml),
   whose header documents the schema, and keep only the labels the tracker
   uses. Commit it as `label-taxonomy.yaml` at the root, or anywhere with
   `issue_tracker.taxonomy` pointing at it.
2. Make sure every label outside `field_only: true` categories exists in the
   tracker, once and under exactly that name: compare the taxonomy with what
   the `available-labels` operation of `do-item tracker` (in the `do-item`
   skill) lists. Values of a `field_only: true` category live in a tracker
   field rather than in tracker labels; `available-labels` lists the site's
   actual tracker labels and does not project field values into the listing,
   so an existing tracker label with the same spelling (for instance, on
   another project on the site) is not evidence that the category has a valid
   mapping. Once local validation passes, `--check-tracker` verifies instead
   that each field-only category maps to one non-facet tracker field of a
   supported type. For ordinary labels, the `--check-tracker` mode of
   `validate-labels.ts` checks only the labels of the set it is given, so it
   finds a missing label when an issue first uses it, not before. A value of
   an open non-field-only category cannot be listed in advance: each ordinary
   tracker label is created in the tracker at its first use, by a person,
   when the check first names it, and filing waits for that label to exist.
3. Optionally set `issue_tracker.file_command: /jig:file-issue`, so the
   other skills that file issues (`do-item`, `decide`, `reflect`, …) tell
   the agent to file through this one.
4. Run the lint in CI on any change to the taxonomy (below).
5. Run the [weekly sweep](#the-weekly-sweep) on a schedule, so an issue
   filed around the tracker scripts is caught.

| Field | Default | What it sets |
|-------|---------|--------------|
| `issue_tracker.taxonomy` | `label-taxonomy.yaml` | The label taxonomy, relative to the repository root |
| `issue_tracker.team` | none (required on Linear) | Linear only: the team the issues are filed in, the prefix of their keys (`ENG` in `ENG-123`) |
| `issue_tracker.labels` | the default roles | Which label is the human-in-the-loop flag, the operator-step flag, the epic flag, the review follow-up flag and the pattern prefix |
| `drive.change_areas_catalog` | none | The change-area catalog labels are derived from when a diff exists |
| `review.taxonomy.categories` | none | The category list an issue's category is checked against; `unknown` is always allowed |

The [configuration reference](https://github.com/jig-harness/jig/blob/main/plugin/CONFIGURATION.md#issue_tracker)
has every field.

## The label taxonomy

A taxonomy is a closed vocabulary in families:

- **types**: what kind of work an issue is; exactly one per issue.
- **statuses**: the workflow states; not labels, listed so the vocabulary
  is complete.
- **flags**: labels that fire a process (a review, a block on closing, a
  human checkpoint). Each says what it fires, which item it goes on and
  when it applies, and may require other labels beside it.
- **groups**: other single-select families, such as a size or a
  repository: at most one label of each, and one when the group is
  required.
- **categories**: multi-select families whose labels share a prefix
  (`area:billing`, `area:search`). A category can be open (any slug
  matching a pattern, for a vocabulary that grows, such as the class of a
  recurring bug; the pattern must match the whole slug, so `[a-z]+`
  accepts `flaky` and refuses `Foo bar`), can reject above a number of labels or warn when none is
  present, and can require an umbrella label beside its own: a facet never
  appears without the label it refines. Categories and flags can also set
  `requires_one_of: [bug, chore]` to allow either prerequisite. If both keys
  are set, all labels in `requires` and at least one in `requires_one_of`
  must be present. Upgrade filing hosts before adding the new key. A category
  marked `required: true`
  needs at least one of its labels on every issue, except one carrying a flag
  or type its `not_required_on` lists, so that an area is never left off. An
  installed plugin refuses a taxonomy key it does not know, so mark a
  category required only once every machine that files has a version that
  reads it.
  A category marked `field_only: true` holds values the tracker keeps in a
  field it reads as labels and does not write through labels, such as a Jira
  field behind `issue_tracker.jira.field_labels` that keeps no issue facet
  (Fix versions read as `fixversion:2.4`): `field_only` keeps its values out
  of label writes and does not itself set that field, so values not written
  through another filing field are set on that field after filing, and a
  field-only category is never recommended or required and no `requires`
  names it or its labels.

### The lint

`skill file-issue check-label-taxonomy` keeps the file honest: unique label
names, closed non-empty types and statuses, every flag firing something
with a scope and a rule for when it applies, every group with labels,
every category with a prefix that no other prefix begins and with labels
or an open pattern that compiles, no type, flag or group label inside a
category's prefix, every `requires` and `requires_one_of` naming labels of
the file outside field-only categories and a present `requires_one_of`
naming at least one of them, every `requires_category` naming a
category that is not field-only, every
`color` six hex digits written as text (`cfd3d7`, no `#`: the colour the
label shows in the tracker, recorded so it does not drift), and no unknown
key (at the top level or in any entry) or repeated key.

```bash
bun --no-env-file --config="<plugin>/runtime/bunfig.toml" "<plugin>/runtime/standalone-harness.ts" -- skill file-issue check-label-taxonomy [label-taxonomy.yaml]
```

Without a path it reads `TAXONOMY`, else `issue_tracker.taxonomy`, else
`label-taxonomy.yaml`. Exit `0` passes, `1` lists the problems, `2` is a
usage error or a missing file. Run it as a CI step on any change to the
taxonomy; it is cheap enough to run always.

### The label validator

`skill file-issue validate-labels` checks one issue's label set against the
taxonomy, before the issue is written:

```bash
bun --no-env-file --config="<plugin>/runtime/bunfig.toml" "<plugin>/runtime/standalone-harness.ts" -- skill file-issue validate-labels [--taxonomy <path>] [--json] [--check-tracker] <label>...
bun --no-env-file --config="<plugin>/runtime/bunfig.toml" "<plugin>/runtime/standalone-harness.ts" -- skill file-issue validate-labels bug small app
bun --no-env-file --config="<plugin>/runtime/bunfig.toml" "<plugin>/runtime/standalone-harness.ts" -- skill file-issue validate-labels --native-type Epic <label>...
```

It rejects (exit `3`) an empty label or one with whitespace around its
name, a label the taxonomy does not define, an open
category's label whose slug does not match, no type or two, two labels of
one group or none of a required group or category, a label with an unmet prerequisite
(a facet without its umbrella), and a flag without a label of a category
it requires. Given the issue's own tracker type (`--native-type`, or the
`nativeType` of the issue JSON it reads), an issue of a type
`issue_tracker.labels.epic_types` lists is checked as if it carried the epic
label, which can satisfy either prerequisite rule; a prerequisite naming
the issue's type or size is met by that facet. It rejects above a
category's `max` and warns, without failing, when
a recommended category is absent. A label of a field-only category is
known, not rejected: it warns that the value is set on the tracker field
after filing, and is left out of the labels to write. Once local validation
passes (including any filing placement check), `--check-tracker` also rejects a label the tracker does not have, a name the
tracker has more than one label of (matching names exactly, case included, as
the tracker scripts do when they write), and any `field_only: true` category
(used or not) whose prefix maps to no field, to a field keeping an issue
facet, or to a field the tracker cannot resolve to one field of a supported
type. Exit `1` means the taxonomy is missing or fails
the lint, the tracker could not be read, or, given a type, the label roles
in `issue_tracker.labels` could not be read; `2` is a usage error. `--json`
prints `{ valid, labels, fieldOnly, errors, warnings, parsed, missing }`:
`labels` is the set to write, and `fieldOnly` the field-only labels left
out of it, which `--check-tracker` does not look up among the tracker's
labels.

## Labels from the change

When the issue follows a change and the repository has a change-area
catalog, the labels come from the repository's
[change-area catalog](https://github.com/jig-harness/jig/blob/main/plugin/skills/change-areas/README.md):
the areas the diff touches carry the labels and flags to apply. Only the
areas a changed file matches directly count, never the areas they imply.
Implied areas answer "what could this change affect?", which is right for
deciding which reviews to run, where running one too many costs little.
Labels answer "what did this change touch?", and a label from an implied
area is a lasting false claim on the record, such as an interface-change
flag on a change that touched only build scripts. A flag the change needs
that no directly matched area carries is a gap in the catalog, to be fixed
there.

Without a diff or without a catalog, the labels come from the description,
against each flag's written conditions and each category's and label's
`notes` in the taxonomy.

In both cases, a label of a category the taxonomy does not mark
`recommended` is added when evidence identifies that particular label—from
its own `notes`, or from the slug matching an open category's `notes`—and
left off unrelated issues. A category's `notes` alone establish only that
the family applies, never which member to pick; when the particular label
is ambiguous (such as which delivery program receives the change), ask the
user or leave it off. `recommended: false` only stops `validate-labels.ts`
warning when the category is absent, and a label such as a delivery
program's may choose the pull request's base branch.
A `field_only: true` category, which is never recommended, is selected
the same way when evidence identifies that particular value from its
label's `notes` (or an open category's slug): its value is never filed as
a label, is left out of the labels to write, and is a step a person owes
on the tracker field after filing
([the label validator](#the-label-validator)).

An issue filed from a diff, or from paths the person filing named, also
gets those paths recorded as its predicted
[footprint](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), as
input for planned dispatcher admission to compare with the work in flight.
An issue filed from a description alone gets none: its labels already carry
the areas.

## The weekly sweep

Every issue filed through the tracker scripts carries its applicable
facets. An epic needs no size. Jira filing allows a
custom-field facet to be omitted when the selected issue type’s create screen
lacks that field. Supplying the facet produces a refusal naming the field
and the issue type.
An issue filed another way, from an issue form or with the forge's own
command, can still arrive without them, and an issue with no priority is
not low priority but unranked, so no pool can work it in order. The pools
report such an issue the next time they read it; the sweep catches the
ones no pool reads.

```bash
bun --no-env-file --config="<plugin>/runtime/bunfig.toml" "<plugin>/runtime/standalone-harness.ts" -- skill file-issue check-fields check          # report only
bun --no-env-file --config="<plugin>/runtime/bunfig.toml" "<plugin>/runtime/standalone-harness.ts" -- skill file-issue check-fields check --yes    # and move them to triage
```

It reads every open issue outside triage through the tracker interface, so
it works on every tracker, and lists each one that lacks a type, a
priority or a size, or carries a label of a facet the repository now keeps
in the tracker's own field. With `--yes` it moves each one not yet started
back to triage, with a comment naming what it lacks; one already started
is listed and left where it is, since moving it would take it from whoever
is working it. The comment goes first and carries a hidden marker, so a
run that stopped before the move finishes it next time without a second
comment.

Where only a person may move a ready issue back, set
`file_issue.sweep.move: false` ([configuration
reference](../../CONFIGURATION.md#file_issue)): the sweep then posts the
same comment and marker and leaves each issue in its state. Such an issue
stays in every later listing, so one that already carries the marker for
what it lacks is passed over before the run's budget is counted, and is
never commented on twice. Give the scheduled run
`--position <file>`, a file the scheduler keeps between runs (a file on the
host, or a CI cache): the run saves its place there, the next one resumes
after the last issue it handled, oldest first, and the read goes on from
the oldest issue when it reaches the end. A population larger than one
run's read is then reached in turn, and an issue whose missing facets
changed is commented on again when the read comes round to it. Without the
file every run reads from the oldest issue, and issues past the read cap
are never reached. An issue whose comment is always refused, such as a
locked one, stops each run at the same place: the run reports the refused
write, and the read moves on once a person settles that issue.

It reads one tracker census within a minute, shared across the listing
pages and the started-issue list. The listing holds at most 20 pages of
100 incomplete issues; this bounds the report, not the size of that census.
It moves at most 50 issues a run, writes paced at 30 a minute, a `Retry-After` waited out up to
3 times; a refused write stops the run, which reports what it moved and
what remains. When more than half of the issues that must carry a facet
lack it, or a store fails closed, it moves nothing and reports the store
instead: that is a store that stopped answering, not a pile of bad
filings. A Jira create-screen gap allows the sweep to continue. The sweep counts and
passes over missing facets whose fields Jira omits from both the create and
edit screens. It prints issue keys, never a title or a body, so a public CI log
holds nothing the tracker does not show.

Schedule it weekly with a tracker credential that may read issues,
comment on them and move them to triage. On GitHub Issues a workflow's own
token does, with `permissions: { contents: read, issues: write }`, when the
configuration names every facet's store (a facet left to the default needs
a credential that can read the organization's issue types and fields).
GitHub's `Retry-After` reaches the sweep only over the HTTPS transport, so
there set `JIG_GITHUB_GRAPHQL_URL=https://api.github.com/graphql` beside
the token: through `gh`, a rate limit stops the run at once. Exit `0` means
it ran (a report without `--yes` still names a store problem it found);
`1` a store problem that kept it from reading anything or, with `--yes`,
from moving anything, a failed read, or a refused write; `2` a usage error.

## The check at opening

The sweep is weekly, and asks only about facets. An issue can also be
checked by itself, as it is opened:

```bash
bun --no-env-file --config="<plugin>/runtime/bunfig.toml" "<plugin>/runtime/standalone-harness.ts" -- skill file-issue check-fields check --issue "<KEY>"                      # report only
bun --no-env-file --config="<plugin>/runtime/bunfig.toml" "<plugin>/runtime/standalone-harness.ts" -- skill file-issue check-fields check --issue "<KEY>" --settle 120 --yes   # and move it to triage
```

It reads that one issue and asks whether it has each facet the sweep asks
for (retired facet labels stay the sweep's to find), and also
whether it carries a label of every group and category the taxonomy
requires, so it catches an issue filed around the tracker scripts' filing
check at once. `--settle <seconds>` (at most 600) reads an incomplete issue
again every 15 seconds for that long before judging it, since a filing may
set a field just after creating the issue. With `--yes` an issue still
incomplete and not started gets a comment naming what it lacks and moves to
triage; with `file_issue.sweep.move: false` it gets the comment and stays. If a
read before either write finds different gaps, the check retries with those
gaps while the issue is still incomplete and eligible. A
started issue, one already in triage and a closed one are reported and left
alone. It prints the key and what is missing, never a title or a body. Exit
`0` means it ran; `1` a store problem, a failed read or a refused write; `2`
a usage error.

Run it from whatever the tracker calls on a new issue. On GitHub Issues
that is a workflow on `issues: { types: [opened] }` with
`permissions: { contents: read, issues: write }`, passing the issue's number
through `env:` and never its title or body into a command; an issue created
with a workflow's own token starts no workflow. It judges an issue once, so
keep the weekly sweep for one that loses a field later.

## Moving to another store

A repository keeps each facet in a store: labels, the tracker's own field
(GitHub's issue type and Priority field), or a custom
field such as an Effort field. The move, `check-fields.ts` in its `move`
mode, carries facets from one store to another, labels to fields, fields
to labels, or field to field, for every open issue. It writes nothing
without `--yes`.

1. **Preview**: `move --target target.yaml --record record.json`, with the
   `issue_tracker.facets` section the repository will commit in
   `target.yaml`. It lists what each open issue would get, and the issues
   whose source gives a facet no value or two, which a person settles
   first. The record it writes keeps the section in force now beside the
   target.
2. **Give the tracker the fields** the target names, where it lacks them:
   an issue type per type, an option per size.
3. **Copy**: `move --record record.json --copy --yes` sets each open
   issue's new store from its old one, and keeps the old one.
4. **Switch**: commit the target section to `.config/jig.yaml`.
5. **Retire**: `move --record record.json --retire --yes` takes the old
   store's labels off (or clears its field) on each issue whose new store
   holds the value. Where someone changed the old store since the copy,
   the new value is copied first and retired by the next run; where both
   changed, the issue is left as it is and listed for a person.

Each run writes at most one update per open issue, paced as the sweep's,
and a run that stopped is resumed by running it again. Its cancellation and
deadline cover prerequisite reads as well as writes; an in-flight operation
settles before the move releases its record lock. Closed issues are
never touched, so they keep their labels as history, and no label is ever
deleted. `move --restore record.json --yes` puts back every value the
record says the move changed, then revert the configuration commit. The
exit codes: `0` done, `3` something left for a person or the next run
(each listed by key), `1` a failed read or a refused write, `2` usage.


Migration writes recheck the live source and destination after pacing and
before each attempt. A changed issue is left as a conflict. The tracker
interface has no atomic conditional update, so a person can still change
an issue between that final read and the remote write. Run a move while
other writers are idle. Commands using the same local record are serialized.
Restore keeps the recorded alias labels, including their original spellings.

A move refuses overlapping source and destination stores, including native
GitHub priority and the named Priority field, and in-place value-map changes.
An unmapped nonempty destination must be mapped before copying; it is never
overwritten as though it were empty. Jira's required native priority cannot
be retired, so a move from that store is refused before copying. A move of
type out of Jira's issue types is refused, and a move into them is refused
when the source keeps type in labels that overlap the fallback labels the
issue types keep: move type from a field into the issue types, or keep type
in labels or a field.


## A durable issue body

The body is written for a reader who arrives after the code has moved
([template](templates/issue-body.md)):

- what the system should do, naming stable things (types, interfaces,
  endpoints, configuration keys, tables), not file paths or line numbers;
- what to achieve, not how: the implementer decides;
- acceptance criteria that can each be checked on their own;
- what is out of scope, where neighbouring code invites a detour;
- an operator checklist of concrete steps when a person must act outside
  the code after the merge, and what a person must decide when the issue
  needs a human checkpoint.

## Files

| File | Role |
|------|------|
| `SKILL.md` | The agent's procedure |
| `skill file-issue check-label-taxonomy` | The taxonomy lint |
| `skill file-issue validate-labels` | The label validator |
| `skill file-issue check-fields` | The weekly sweep and the move between stores |
| `skill do-item tracker` | The start operation queues a filed issue for the factory identity or a served person after the tracker's creation window |
| [`sweep.ts`](https://github.com/jig-harness/jig/blob/main/packages/harness/src/skills/file-issue/lib/sweep.ts) | The sweep's reads, moves and bounds |
| [`move.ts`](https://github.com/jig-harness/jig/blob/main/packages/harness/src/skills/file-issue/lib/move.ts), [`move-record.ts`](https://github.com/jig-harness/jig/blob/main/packages/harness/src/skills/file-issue/lib/move-record.ts) | The move's phases and its record |
| [`pace.ts`](https://github.com/jig-harness/jig/blob/main/packages/harness/src/skills/file-issue/lib/pace.ts) | How the sweep and the move pace their writes and report a failure |
| [`sections.ts`](https://github.com/jig-harness/jig/blob/main/packages/harness/src/skills/file-issue/lib/sections.ts) | The `issue_tracker.facets` sections a move goes between |
| `shared/taxonomy/taxonomy.ts` | The schema and the lint's rules |
| `shared/taxonomy/validate.ts` | The validator's rules |
| `templates/issue-body.md` | The issue body skeleton |
| [Tests](https://github.com/jig-harness/jig/tree/main/tools/packages/harness/file-issue) | The self-tests, with good and bad taxonomy fixtures |

For a move from custom facet labels, keep the former full facets section in a
YAML file and pass `check --yes --retired-from former-facets.yaml` to the weekly
sweep after switching. This preserves the old prefixes and label mappings in
its retired-label search. Without this option the sweep searches the default
label representation. Keep the file while clients may still use that store.
