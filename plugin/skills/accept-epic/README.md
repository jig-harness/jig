# accept-epic: a verdict on whether an epic delivered its designed scope

When an epic's ordinary children finish, someone has to say whether the epic as a
whole delivered what it was designed to deliver before it closes
([M9](https://github.com/jig-harness/jig/blob/main/modules/M9-tasks-memory/README.md#an-epic-closes-on-an-accepted-verdict)).
Child-by-child completion does not answer that: a criterion can fall between
children, a child can be closed without its work, and the epic's entries on
the status pages can outlive it. `/jig:accept-epic <epic>` is that review,
run with fresh context: it checks the merged code, tests and documents
against the epic's acceptance criteria and records one of three
[acceptance verdicts](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) as a comment on the epic:

| Verdict | Means | What follows |
| --- | --- | --- |
| `ACCEPT` | Every criterion is met, no child or tail is left, the status pages no longer list the epic, and no operator check is owed | A person closes the epic through the epic sweep's `--close-accepted` mode |
| `ACCEPT-WITH-FOLLOWUPS` | The designed scope is delivered, with tails, operator steps, status-page cleanup or follow-ups still owed | A pull request cleans up the status pages, a person settles the tails through `--settle-followups`, and the epic waits for a clean `ACCEPT` from a fresh review before a person closes it |
| `REJECT` | A criterion is unmet, unmerged or contradicted | A person approves the proposed gap issues or revises the criteria |

## What it does and does not do

Its script (`scripts/accept-epic.ts`) does the mechanical part: it reads the
epic and every child through the tracker (refusing a partial list), counts
them, derives the epic's `design/plan.md` and `ROADMAP.md` entries from a title
naming its plan item (`Item 61: …`), or takes them from a scope input, and
checks them on the freshly fetched integration branch, and computes the
**watermark**: a digest of the children's membership, states and close
times that changes when a child is added, removed, reopened or re-closed, and
not when someone comments on a closed child. The comment it posts carries
that watermark, the description's hash and the integration commit in an
`epic-acceptance-meta` record
([RECORDS.md](../../RECORDS.md)), with the verdict marker on its last line, so
a later reader knows whether the verdict still describes the epic.

It never closes the epic, moves a tail or files an issue. A person confirms
closure, because on a host where an unattended session shares a person's
login, a comment alone cannot prove a person wrote it
([MECHANISMS.md](../../MECHANISMS.md#where-the-boundary-rests-on-instructions)).

## Using it

```text
/jig:accept-epic "#123"
```

The session snapshots the epic, reviews each criterion at the integration
commit, writes a report with a row per criterion and its evidence, and posts
it. A verdict the facts contradict (an `ACCEPT` with tails left, say) or a
snapshot that went stale while the review ran is refused before anything is
posted. Commands, inputs and exit codes are in [SKILL.md](SKILL.md).

Closing is do-item's [epic sweep](../do-item/references/epic-sweep.md): run
its `--close-accepted` mode without `--reply` to print the confirmation line, post that line on the epic, then run it again with the reply's link.

The dispatcher lists acceptance needs under `jig ask --waiting` and on its
dashboard. To request a fresh review when external evidence changed, preview
`jig send pickup@<owner>/<name> <EPIC> accept --dry-run`, then send the
request. The owner host checks it against the epic's current children and
description before it starts a pass.

## Configuration

It reads the tracker settings every skill reads (`issue_tracker.*` in
`.config/jig.yaml`): the `manual_ops` label, the workflow states that decide
whether a child is done, abandoned or a tail, and the extractable-tail labels
([CONFIGURATION.md](../../CONFIGURATION.md)). The owner host enables automatic
reviews by adding `epic-accept` to
[`repositories[].stages`](../../CONFIGURATION.md#the-machines-dispatch-file).
