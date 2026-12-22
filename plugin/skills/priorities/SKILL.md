---
name: priorities
description: "Validate or update a repository priorities/v1 record, the host's individual priorities file or its lane weights. Never starts work (do-item) or drives a pull request (drive-pr)."
argument-hint: "[validate | weights | the change you want]"
disable-model-invocation: true
---

# Priorities: declare what the line should start next

A [priorities record](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
states a level's objectives (`priorities/v1`); the host's
[weights file](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
says how the weighted [priority lanes](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)
share the starts, and the host's individual priorities file
(`$JIG_HOME/priorities.local.yaml`) overrides a repository's record on that
host for one person. This skill prepares and checks a change to any of them.
The shortlist preview and the progress review are not part of this release:
see [What this release leaves out](#what-this-release-leaves-out). The human's page is
[README.md](README.md); the fields are in
[CONFIGURATION.md](../../CONFIGURATION.md#priorities). Run from the consumer
repository; `<skill-dir>` below means this installed skill's absolute
directory.

A `skill …` command runs in the
[standalone harness](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md);
exit `4` with a message from the launcher means that the harness is not
installed or not verified, and nothing ran: report it, with the remedy it names.

It never launches work, never writes the tracker and never changes an
issue's Priority field. To start an item hand over to `/jig:do-item`; to
drive a pull request, to `/jig:drive-pr`.

## Which change

| The person wants to change | Where it lives | What you prepare |
| --- | --- | --- |
| The repository's objectives, their classes, epics or shares | `.config/priorities.yaml` on the default branch | A pull request plan |
| How the lanes share starts on this host | `$JIG_HOME/weights.local.yaml` (`~/.jig/weights.local.yaml`), `lanes:` | A local diff for the host's owner |
| What this host serves for one person | `$JIG_HOME/priorities.local.yaml` (`~/.jig/priorities.local.yaml`), an `individual` record that overrides the record of each repository it names on this host | A local diff for the host's owner |
| The site's record | the hub's operator configuration | Nothing: name the hub's procedure and stop |

Write the record from the person's stated goals. Never infer objectives from
the order of a plan page or from the tracker's Priority fields. When the
goal, the class (`core`, `tactical`, `peripheral`) or the epics are unclear,
ask: with Claude Code's `AskUserQuestion` where the session can use it, as a
plain-text numbered question in any other interactive runtime (one numbered line per option, the recommended one first and marked as the default where there is one, which the reply `default` takes), and with
nobody to answer, stop and state the question rather than pick.

## Check what is there

```sh
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill priorities priorities validate [--file <path>]
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill priorities priorities validate --local [--file <path>]
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill priorities priorities weights [--file <path>]
```

`validate` exits 0 for a valid record, 1 with every problem named (an
unknown field, a duplicate id, an empty selector, a negative value, a share
above one, a lane's shares above one, both or neither of `epics` and
`refs`), 2 for a usage error. A reference to another level's objective is a
note: it resolves only where that level's record is read. `validate
--local` reads the host's individual priorities file (or `--file`) as the
dispatcher does: it refuses a dangling link, a file that is not regular, a
file Git tracks, a file or directory above it that another user owns or
others may write, a record that is not `individual` and a reference of its
own that does not resolve, and exits 1 naming why, since such a file blocks
objective allocation on the host. Run in a repository's checkout, it also
refuses a reference to an objective that checkout's `.config/priorities.yaml`
lacks. A missing, blank or comment-only file overrides nothing and exits 0. `weights` prints
each lane's weight and share and exits 1 when the file has a problem; a
problem takes the lane, or every weighted lane, out of rotation, and the
tick report names it too.

## Prepare the change

- **Repository record.** Prepare a pull request plan: a branch name, the
  edited `.config/priorities.yaml` (with `revision` raised by one) and the
  `validate` output for its body. Show the plan and
  stop: the person, or the session they hand it to, opens the pull request
  under the repository's pull-request policy.
- **Weights file or the individual priorities file.** Prepare a local
  diff: write the proposed file beside the current one and show `diff -u
  <current> <proposed>` with the `weights` or `validate --local --file
  <proposed>` output. The host's owner applies it. Keep the individual file owner-only (`chmod 600`, in an owner-only
  directory) and outside any repository. Never put an individual record or
  a person's identity in a pull request.

## Batchable work

When a signal suggests several small issues could go in one pull request,
ask `work-batch`'s own rules, never a copy of them:

```sh
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill priorities priorities batchable --issues issues.json
```

It passes the issues in `issues.json` (a JSON array in pool form, as
`/jig:work-batch` documents) to work-batch's eligibility mode and prints
its verdicts. Report them; hand any
batch to `/jig:work-batch`.

## What this release leaves out

The objective allocation preview (`shortlist`) and the progress review
(`review`) read the dispatcher's ranking and state database, which this
release no longer ships. They are rebuilt with the hosted Hub under the
managed-execution work ([#3536](https://github.com/jig-harness/jig/issues/3536)),
where no child item names them yet. Until then, say so when asked for a
shortlist diff or a progress review, and prepare and check the record,
the individual file or the weights as above. Never reconstruct either from
tracker fields.
