# Sweep open epics

## Contents

- [Close on an acceptance verdict](#close-on-an-acceptance-verdict)
- [Prepare and propose](#prepare-and-propose)
- [Verify and accept](#verify-and-accept)

Use this procedure on demand when coordinating the closure of open epics.
An epic an [acceptance review](../../accept-epic/SKILL.md) judged closes on
its verdict ([Close on an acceptance verdict](#close-on-an-acceptance-verdict));
the proposal and reply below are for a waiver of epics nobody reviewed. The
tracker supplies the live issue type, states and children. The coordinator
supplies the evidence about the scope because a tracker state cannot say
whether a plan entry still describes work the epic was meant to deliver.

Run the commands from the repository root. `<skill-dir>` is the directory of
the `do-item` skill (`${CLAUDE_SKILL_DIR}` in `SKILL.md`); a reference page is
never substituted, so replace it with that path yourself. The commands use the configured tracker adapter and its credentials.
Use an identity that can read the issues for a proposal and can comment,
move children and close epics in the configured repository for acceptance.

## Close on an acceptance verdict

When `/jig:accept-epic` recorded an accepting verdict, close the epic on it
without a proposal. Both modes take the epic's scope input (one entry for the epic, in
the shape of [Prepare and propose](#prepare-and-propose); `plan` and
`roadmap` may be `null` when the epic's title names its plan item as
`Item <N>:`)
and read the epic, its children, its newest verdict and the integration
branch afresh.

```sh
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item epic-sweep --close-accepted --epic "<KEY>" --input scope.json
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item epic-sweep --settle-followups --epic "<KEY>" --input scope.json
```

Without `--reply`, each prints what it would do and the confirmation line a
person posts on the epic: `Confirm <mode> <KEY> sha256:<digest>`, where the
digest binds the mode, the epic with its title and labels, the verdict comment's link, the scope
input, the children and operator steps the mode moves, and the standing list
that receives person checks and operator steps. A person with
tracker write authority posts a reply on the epic whose last line is that
line, after the verdict. Run the command again with `--reply "<the reply's
URL>"`; an edited reply, one on another issue, one posted before the verdict
or one naming another digest is refused.

- **`--close-accepted`** closes only a clean `ACCEPT`: the newest verdict must
  be a valid, write-verified, unedited `ACCEPT` whose metadata matches the
  epic's description hash and child watermark now, and records no open
  child, no tail, no operator check and no status-page entry left. The
  command checks again that no child is open, the epic carries no
  `manual-ops` label or owed operator checklist, and the plan and roadmap
  entries are gone from the integration branch, then records where the
  closure was confirmed and moves the epic to done. A `REJECT`, an
  `ACCEPT-WITH-FOLLOWUPS` or an invalid newest verdict is refused, even when
  an older `ACCEPT` stands behind it.
- **`--settle-followups`** closes only an `ACCEPT-WITH-FOLLOWUPS` that still
  matches the epic, on one confirmation and with no second review. File the
  bugs and follow-ups the person approved first, `related` to the epic and
  outside it. Every proposal in the verdict's report needs an answer in the
  scope input, by the title the report gave it: `remainder` with its issue
  when it was filed, or `declined` when the person turned it down or filed it
  under another title (name that issue in `remainder` too). The command
  checks and prints both. A verdict whose report neither lists proposals nor
  says that nothing is proposed, as one recorded by an earlier version may,
  is refused and needs a fresh `/jig:accept-epic`. Unlike a waiver's remainder, a filed one may already
  be started or done.

  ```json
  {
    "scopes": [
      {
        "epic": "#123",
        "plan": null,
        "roadmap": null,
        "remainder": [{"title": "Export drops the last row", "issue": "#456"}],
        "declined": ["Tidy the export dialog"]
      }
    ]
  }
  ```

  The command then:
  1. moves each person check to the standing `issue_tracker.person_checks`
     list, and each ordinary tail and open ordinary child out of the epic,
     linked to it by a `related` relation. An ordinary child that has not
     started goes to the backlog; one under way keeps its state. A new
     verdict, or a confirmation edited or removed, stops the remaining moves;
  2. records the epic's operator steps on the standing list once, and refuses
     a checklist it cannot read;
  3. reads the epic again and closes it when the verdict, the confirmation
     and the filed follow-ups still stand, the epic's title, description,
     labels and state are the confirmed ones, and no child was added,
     reopened or finished meanwhile. The closing comment names each child
     that moved out. Otherwise the epic stays open and the
     message says what changed.

  When a run is interrupted, repeat it with the same `--reply`: it recognizes
  the children it already moved by the comment it left on each, and finishes
  the rest without writing anything twice.

  A status-page entry still on the integration branch does not block: the
  output (`statusLeftovers`) and the closing comment name it, for a pull
  request to remove. When the epic mentions a status page and neither its
  title nor the scope input names an entry (`statusSource` is `ambiguous`),
  nothing was checked, and the closing comment says so.

On a host where an unattended pass shares the person's tracker login, the
confirmation reply is process evidence, not proof that a person wrote it; a
pass never posts one.

## Prepare and propose

Prepare one scope assessment per epic in a JSON file. Name the headings as
they appear in the committed plan and roadmap, without the Markdown heading
prefix. Use a path relative to the repository root. Use `null` only for an
epic with no corresponding entry. An empty `remainder` means the assessed
scope leaves no work for the backlog.

```json
{
  "scopes": [
    {
      "epic": "#123",
      "plan": {"path": "design/plan.md", "heading": "Batch export"},
      "roadmap": null,
      "remainder": [{"title": "Export saved filter presets"}]
    }
  ]
}
```

```sh
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item epic-sweep --propose --input scope.json
```

Save the command's JSON output as `proposal.json`. It lists the shipped
children, tails and remaining ordinary scope
alongside the plan references and proposed outcome. An ordinary open child
keeps the epic open, with the next child named. An epic without an
assessment needs one before it can be accepted. An epic carrying
`manual-ops` or in a distinct `ops_pending` state needs an
`Operator Checklist` on the epic before acceptance.
A proposed backlog remainder stays visible in the proposal. The proposal command makes no
tracker writes.

Present the proposal in a comment on a tracker issue in the configured
repository. Put the proposal's `marker` on the last line. A person with
tracker write authority replies on the same issue with `accept all` or
`all except #123, #456`, using the tracker's own issue keys for exclusions.
The sweep matches the reply to the most recent preceding proposal marker
posted by a trusted tracker writer. Keep the original proposal JSON and
the link to the reply.

## Verify and accept

The pull request that delivers an epic's designed scope removes its plan
entry and its roadmap entry wherever listed. Keep those references in the
assessment so the command can check that the headings have left the
integration branch. File any proposed remainder as backlog issues with native related links to
the epic. Set `issue` on each corresponding remainder entry in the scope file
to the new issue's key. Keep the proposed titles and references intact.

```sh
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item epic-sweep --accept --input scope.json --proposal proposal.json --reply "<tracker reply URL>"
```

The command checks the original proposal and the person's reply, rereads the
epics and their children, and checks that the plan and roadmap headings have
left the integration branch and that the remainder is represented by linked
backlog issues. Any acceptance verdict blocks closure, and so does an invalid
newest one: an epic a review judged closes or settles through
[its verdict](#close-on-an-acceptance-verdict). For accepted epics that
meet these conditions, the command links and comments on the tails,
transfers them, then records the waiver with the reply link before closing
the epic. If the epic itself owes operator steps, the command records those
on the standing list before closing the epic.

Set `issue_tracker.person_checks` to the key of the standing open
[person-checks list](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md).
If an accepted epic needs to transfer a person check and the setting is
missing, the command refuses the transfer and names the setting.
