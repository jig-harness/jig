# The handoff from filing

## Contents

- [What the comments are](#what-the-comments-are)
- [Restoring a saved plan](#restoring-a-saved-plan)
- [Mapping filing inputs](#mapping-filing-inputs)
- [Posting the mapped plan](#posting-the-mapped-plan)
- [When the run stops early](#when-the-run-stops-early)
- [Completing a filing](#completing-a-filing)

Read this when an epic was filed with its sub-issues and has no rendered
`## Execution Plan` yet, or carries one of the comments below. The planner only
reads these comments and writes the one it needs; it never files issues.

## What the comments are

Filing an epic with its sub-issues, or splitting an existing issue, ends by
planning the parent once it has two or more children, or one child with a
precedence on an issue outside the epic. The filing creates the parent and its
children **without** blocker relations and without a plan section; this skill is
the only thing that renders an `## Execution Plan` or writes blockers between an
epic's children. Filing carries its own judgment in as comments on the parent:

| Comment heading | Holds |
| --- | --- |
| `## Filing inputs (plan-epic)` | The filing's judgment, posted **before** the children had keys, so it names them by stable child keys: each `**Plan child key:** <key>` marker in a child's body, the parent's creation key and plan fingerprint when the parent description carries them, and each child's saved `request` |
| `## Plan inputs (plan-epic)` | The same judgment mapped onto the issue keys the tracker assigned, as a fenced JSON `plan.json` |
| `## Plan apply intent (plan-epic)` | Posted before each `apply` of a filing: the current mapped-plan comment, the proposed digest and the row keys this run may apply |
| `## Filing plan complete (plan-epic)` | Marks a filing whose plan applied cleanly, with `Filing input comment: <id>` |

Filing-time judgment maps into `plan.json` as follows:

| Filing-time judgment | Goes into `plan.json` as |
| --- | --- |
| Each precedence between two planned children (dependency or conflict, with its reason) | `edges[]`, child keys mapped to the keys the tracker assigned |
| A precedence on an issue the run did not create (outside the epic, or a child that already existed) | `edges[]` with that issue's key as `from` or `to` |
| Each child's conflict surface | `lanes[]` |
| The one-line purpose of the sequence | `intent` |
| The parent's assessed priority, when it was filed with none | `epicPriority`; `propose` refuses a plan for a priority-0 epic without it |

## Restoring a saved plan

Before generating a skeleton, check whether the parent already has an
`## Execution Plan` section.

1. With a rendered section, start from `init-plan`: it recovers the intent,
   lanes, edge reasons, batches and notes the section records.
2. Without one, read the parent's latest `## Plan inputs (plan-epic)` comment and
   restore its fenced JSON to `plan.json` before proposing. Do not run
   `init-plan` over it.
3. With no such comment but a `plan.json` in this worktree's scratch directory,
   reuse that file.
4. If both exist and differ, stop and reconcile the unpublished local edits
   with the comment first.

## Mapping filing inputs

Read the latest `## Filing inputs (plan-epic)` comment of an unfinished filing.
Compare comment times: when a newer `## Plan inputs (plan-epic)` comment already
maps that filing, use the mapped plan and do not replay the older keyed inputs
over a later rendered plan. Otherwise:

1. Verify the comment's parent key and, when the parent description carries
   them, its creation key and plan fingerprint.
2. List the parent's children and match each saved key to exactly one final
   `**Plan child key:** <key>` marker.
3. Compare each matched child's title, description, project and labels with its
   saved `request`. Priority and state may have changed in an earlier partial
   apply, so check them against the live plan instead.
4. Stop on a missing, duplicate or changed child rather than guessing a key.
5. Map every saved precedence and lane through those keys, keep external keys,
   and set the saved intent in `plan.json`; use the saved assessed
   `epicPriority` when present.

For a parent that already has a rendered plan, start with `init-plan` and add
the new filing inputs to it. For an unplanned parent, use the saved mapped
comment if present; otherwise build the plan from the keyed inputs when they
cover every open child. When an earlier single-child split had no plan and so
no filing-input comment, start with `init-plan` for all live children, assess
that earlier child's lane, and overlay the new keyed inputs. If the mapped
comment or the local plan disagrees with the keyed inputs for the same children,
stop and reconcile before proposing.

Read every new child's comments in step 2 of the workflow as well: filing and
planning can be separated by an approval wait or a resumed session, and scope
may have moved into a comment. Also read each outside-epic issue an edge names.
The workflow's closures do not apply to newly created children; children that
already existed get steps 2 and 3 in full. A fresh parent's children usually need
priority changes, so expect an approval table: that one approval completes the
filing.

## Posting the mapped plan

Until the first `apply` renders a plan section, `init-plan` cannot recover
filing-time judgment from the parent description. Before `propose`:

1. Write the mapped plan to `plan.json`.
2. Post it on the parent as a comment headed `## Plan inputs (plan-epic)`, with
   the JSON in a fenced block.

When a person declines an approval row, the amendment updates the local file
only. Post the comment again (same heading, replacing the prior one) every time
`plan.json` changes this way, before the next `propose`; otherwise a resume from
another worktree revives the plan the person just declined. Once `apply` has
rendered the section, a later run recovers the same inputs through `init-plan`
and the comment is only history.

For a filing with a `## Filing inputs (plan-epic)` comment, before **each**
`apply` post and read back a `## Plan apply intent (plan-epic)` comment naming
the current mapped-plan comment, the proposed digest, and the row keys this run
may apply (automatic rows, plus approved rows only after approval). It is the
recovery record for an audit comment that fails after writes land. If `apply`
returns a different row list, reconcile the intent against the printed result and
the tracker's live state; do not infer that every proposed row landed. A run with
no rows adds no new intent but must settle any earlier unmatched intent.

## When the run stops early

A filing is not finished until `apply` exits `0` with nothing awaiting approval.
Before then some blocker rows may already have applied while others or priority
changes still await approval: read the live relations on resume, and do not pick
up a child whose predecessor has not landed. If the run stops early (approval
declined without an amended plan, a crash, a lost session, no tracker access),
report the parent as filed but unplanned and give `/jig:plan-epic <parent>` as
the resume command. Re-running is safe: every row is recomputed from the
tracker, and the judgment comes from the saved plan.

## Completing a filing

Before treating a filing as complete, match every apply intent for its mapped
plan to a later `**/jig:plan-epic applied**` audit comment covering the rows that
actually landed. A later `apply` that applies no rows does not clear an earlier
exit-14 obligation. If an audit comment is missing, use the saved intent and the
earlier apply output to verify each landed row against the tracker, post the
recovered row summary on the epic, and read it back. Stop for reconciliation if
the landed set cannot be established. An exit-4 residue also needs a clean retry:
a rendered heading or an audit comment alone does not prove the plan has no
residue.

After `apply` exits `0` with nothing awaiting approval and every apply intent has
a verified audit comment, make sure there is exactly one
`## Filing plan complete (plan-epic)` comment with `Filing input comment: <id>`
for the latest keyed filing-input comment: post it and read it back if absent.
That lets a later planning run tell an earlier completed split from one whose
children exist but whose blockers were never verified. Exit `4`, `14` or `15` is
unfinished even when the `## Execution Plan` heading is present: leave the
completion comment absent and report the parent for recovery.
