# Change notes

A pull request records what it changes for a reader in a **change note**: a
small Markdown file in this folder, one per pull request, named after the
branch or the change (`changes/notion-store.md`). It never edits
[CHANGELOG.md](../CHANGELOG.md) or the plugin's version. After the merge, the
release step (the `changelog` skill's, run by `.github/workflows/release.yml`)
writes every note into the changelog, moves the version when a note asks for
it and deletes the notes; the release commit is tagged once its gates pass. Two pull requests then never
edit the same lines, so merging one does not put the others in conflict.
Why: [ADR-0004](../docs/adr/ADR-0004-change-notes-released-after-the-merge.md);
the practice is [M12](../modules/M12-parallel-agent-ergonomics/README.md)'s.

## When a pull request needs one

CHANGELOG.md is read by the teams that use Jig: the people who install the
`jig` plugin, and the people who adopt its modules, templates and reference
gates in their own repositories. A pull request adds a note when one of them
would notice what it changed, and only then
([M16](../modules/M16-releases-versions/README.md)):

- **A note:** anything under `plugin/` (the gates require one, with
  `release`, since machines receive the plugin only as a new version); a
  module's practice, criteria, templates or reference gates; the profiles,
  principles, adoption guides, GLOSSARY.md, CONFIGURATION.md and the other
  documents a team reads to adopt Jig, when what they say changes.
- **No note:** the website (jig-harness.dev is deployed, not released); CI
  workflows and their cost; Jig's own scripts, tests and agent skills
  (`scripts/`, `tools/`, `.claude/`); the documents only its maintainers read
  (AGENTS.md, CONTRIBUTING.md, `design/`, the plan, the roadmap, ADRs about
  how Jig itself is built); a wording fix that changes nothing a reader does.

A pull request that changes only what needs no note simply has none: the
gates ask for a note only where `plugin/` changes.

## Writing one

The website's [What's new](https://jig-harness.dev/whats-new/) shows the first
sentence of entries under Added, for 14 days and the newest of each part of Jig
only. Let that sentence say what a person can now do, in plain words and in 40
to 210 characters. The page leaves out a sentence that starts in bold, holds
code or has a name only Jig's own code uses. It follows a later correction of
the note, and drops a note that is deleted without a release.

```markdown
---
release:
  plugin: minor
  harness: patch
---

One or two sentences that sum up the release, when it needs them.

### Added

- What was added, written for someone who uses Jig: what it does and where
  it is. Mark a change that breaks something a consumer relies on as
  **Breaking:**, and declare what the consumer does (see Consumer actions
  below).

### Fixed

- What was wrong, as the user saw it, and what happens now.
```

- **`release`** maps each changed product (`plugin`, `harness`, `hub`) to
  `patch`, `minor` or `major`, as
  [semantic versioning](https://semver.org) names them (inline
  `release: { plugin: patch, harness: minor }` works too). Every pull request
  that changes a product's shipped inputs asks for a release of that product
  (`bun run gates` fails otherwise); tests and documents do not count. Before
  1.0.0 a breaking change asks for `minor`.
- **`unreleased: <reason>`** marks a note with no effect for any product's
  users (such as a tests-only or repository-docs note) and states why; it
  cannot appear beside `release:`. The release step leaves such notes in
  `changes/` without writing them into any changelog, and `bun run gates`
  fails on any note that sets neither `release:` nor `unreleased:`.
- **`breaks_older_readers: true`** (optional, requires `release:`) marks a
  change that makes the hub write something an older release cannot read. The
  release step passes this fact on for the signed release list.
- **First-release summaries (`changes/summaries/<product>.md`)** are not read
  as change notes; for Keep a Changelog products, the release step picks up a
  product's summary on its first release (or its `first_version` transition
  release while its previous version is lower), refuses any unfilled `[[...]]`
  placeholder, and removes the summary file when that release runs.
- **The sections** are
  [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)'s change types,
  each a `###` heading with a list: `Added`, `Changed`, `Deprecated`,
  `Removed`, `Fixed`, `Security`. Each change is one list item, however many
  lines it takes.
- **The text before the first section** is the release's summary, so only a
  note with `release` may have one. The notes waiting when the release step
  runs are one release, at the largest bump any asks for; their summaries
  are joined in the order the merges landed, then by file name, and so are
  their items under each type.
- **A new migration of the Hub's schema:** the list item says which version it
  brings the database to ("to schema 13") and adds a sentence of its own:
  "Way back after serving: yes." or "Way back after serving: no." Yes means
  that the release before it can go on once this one has made decisions,
  either on the same database after a documented command, or by a `restore`
  that replays every kind of entry the new release writes. Prove a `restore`
  with the earlier release's
  [`rehearse-restore`](../packages/hub/README.md#rehearse-a-way-back). With no,
  a deployment plans the switch as forward-only.
  `tools/packages/hub-way-back-notes.test.ts` fails without the statement.
- No `#` or `##` heading: the release step writes the version and its date.
- Links are relative to the note, as in any Markdown file here
  (`[M12](../modules/M12-parallel-agent-ergonomics/README.md)`); the release
  step rewrites them for CHANGELOG.md and leaves a link shown as code alone.
  Write links inline: a reference definition is refused, since every note's
  labels would share CHANGELOG.md's.
- A note holds headings, list items, paragraphs, inline links, code spans and
  emphasis, nothing else: no code block, raw HTML, quote, table, image or
  line of only `=` or `-`. Each could change how CHANGELOG.md renders after
  the note. Bun's Markdown parser reads the note, so what it reports as
  another kind of element is refused, wherever the construct sits.

## Consumer actions

For every change under `plugin/`, ask: **does a consumer have to do
anything?** A team that uses Jig may have to rename a configuration key,
change a runbook that describes the old behaviour, or move a machine to a
newer plugin source. When it must or should, the entry says so after its
description, as a [consumer action](../GLOSSARY.md):

```markdown
- **Breaking:** A stopped drive is re-armed by the dispatcher, not by hand.
  **Consumer action:** required at instructions, machine. Remove the manual
  restart step from runbooks and point the plugin source at the current
  release. **Detect:** `text:restart the drive`, `plugin-source:old`.
```

- **The strength**: `required` (the consumer is wrong or broken until it
  acts) or `advised` (it works, and acting is better or avoids a coming
  removal). Then `at` and the **levels**, separated by commas: `machine`
  (what runs on the host that drives the repository: the plugin source, a
  scheduled job), `configuration` (its `.config/jig.yaml`) or `instructions`
  (its own agent instructions, runbooks and documents that describe Jig's
  behaviour). Then a full stop and the instruction, in plain language, at
  most 400 characters: link to the detail rather than repeat it.
- **`none`**: `**Consumer action:** none.` says the entry asks nothing, so a
  reader can tell "asks nothing" from "nobody said".
- **`retracts`**: `**Consumer action:** retracts <id>.` withdraws a wrong or
  obsolete action of an earlier release, by its id in
  `plugin/consumer-actions.json`.
- **`**Detect:**`**, optional: hints that a repository is affected, each a
  code span, separated by commas. `config:<dotted.key>` when the key is set
  in `.config/jig.yaml` (`config:!<dotted.key>` when a new key is absent),
  `text:<phrase>` when the phrase appears in the repository's instructions
  and runbooks, `file:<glob>` when a tracked file matches the glob from the
  repository root, `plugin-source:<kind>` when the host's plugin source is of
  that kind (`old`, `path`, `project-scope`). Configuration changes the audit
  can see in [config-schema.yaml](../plugin/skills/audit/config-schema.yaml)
  need no hint; a changed behaviour that a runbook may describe needs the
  `text:` phrase that would show it.

Every `**Breaking:**` entry carries one (`.config/jig.yaml` sets
`changelog.consumer_actions: true`), `none` included; any other entry may.
Write the marker exactly `**Consumer action:**`: the check also refuses a
near miss (`**Consumer Action:**`, `**Consumer action**:`) and a
`**Detect:**` with no declaration before it. It refuses a malformed
declaration: an unknown strength, level or hint kind, a `file:` glob that
leaves the repository, an instruction over the cap, a declaration in a nested
list item, and two entries waiting for one release that declare the same
action written differently (in whitespace, or the order of levels or
hints). After the merge, the release step writes the entry into
CHANGELOG.md as it is and derives `plugin/consumer-actions.json`, the record
the plugin ships, in which the action gets its id: the version, `#` and eight
hexadecimal digits computed from the entry's text. The record's format is in
the [changelog skill's scripts reference](../plugin/skills/changelog/references/scripts.md#the-consumer-actions-record),
and the [design](../design/consumer-actions.md) says how a consumer
repository is checked against it.

## Checking a note

`bun run gates` reads every note the way the release step will, and fails
a branch that edits the changelog's Unreleased or release sections or moves
the version itself. Correcting an earlier release's text, or correcting or
removing an entry already under Unreleased, stays a direct edit to
CHANGELOG.md; adding one does not.

To see what the release step will write without writing it:

```sh
bun scripts/release.ts --dry-run
```

A run writes at most one version per unheld product: the notes naming a
product become one release of that product, since the tree it releases already
holds the code of every merge that landed before it ran; notes marked
`unreleased: <reason>` stay in `changes/` without being written into any
changelog, and notes for a held product wait in `changes/` until it is
released.
