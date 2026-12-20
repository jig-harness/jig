---
name: docs
description: "Check a docs tree against governance rules (frontmatter, index, dates, scars, deferrals) and missing docs; holds CI/hook gates. Use before docs changes or to plan a tree. Not for descarring (descar) or ADRs (adr)."
argument-hint: "[--json] [--base <ref>] [--type service|library|application]"
allowed-tools: "Read Write Edit Grep Glob Bash(bun *) Bash(git *)"
---

# Docs: one pass over a governed docs tree

A docs tree governed by Jig's docs-governance module
([M4](https://github.com/jig-harness/jig/blob/main/modules/M4-docs-governance/README.md))
holds every document to a frontmatter schema, keeps a generated index,
moves `last_updated` with the body, keeps approved pages free of review
[scars](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), and makes a
deferral name the tracker item that carries it. This skill runs each of those
gates over the tree, flags drafts nobody finished, and lists the documents the
project should have and does not. The gates themselves are scripts of the
[standalone harness](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md),
so a repository's hooks and CI run the same code. The human's
page is [README.md](README.md).

### Paths and working directory

`${CLAUDE_SKILL_DIR}` in the commands below stands for the absolute path of the
directory containing this `SKILL.md`. Claude Code fills it in. In any other
harness, replace it with that path yourself before running a command: a shell
would expand the unset variable to an empty string.

Run every command from the root of the repository whose docs you are
checking. Never `cd` into the skill directory.

A `skill …` command runs in the
[standalone harness](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md);
exit `4` with a message from the launcher means that the harness is not
installed or not verified, and nothing ran: report it, with the remedy it names.

## Not this skill

- **Removing scars** from a page: the pass reports them; `/jig:descar`
  removes them, with the judgment a lint cannot make.
- **Writing a decision record**: `/jig:adr`.
- **Promoting an agent's memory** into the docs tree: `/jig:promote-memory`.

## 1. Run the pass

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill docs docs --json
```

It detects everything it needs and reads the `docs` section of the
repository's Jig configuration only where detection is wrong:

- **The docs tree**: `docs.root`, else the first of `docs/`, `doc/`,
  `documentation/` that exists. A tree, or a schema, that leads outside the
  repository once symbolic links are followed is refused: the index is
  written under it. A link to a folder or a schema inside the repository is
  read as its target, the path git reports its files under.
- **The schema**: `docs.schema`, else the shallowest
  `frontmatter-schema.yaml` (dotted or not, `.yaml` or `.yml`) under the docs
  tree. The repository's own schema is the one that applies: never check its
  documents against M4's template or rules of your own.
- **Promoted documents**: the scar lint scans documents whose `status` is
  `approved`, or the statuses `docs.promoted_statuses` lists instead (a corpus
  whose lifecycle ends in `active` lists `[approved, active]`). A document with another status is not
  scanned, and a named one is reported as such.
- **The index layout**: `docs.index` (`preamble`, `descriptions`,
  `descriptions_from_readme`, `order`, `frontmatter`) adds a "start here"
  section, a line per category, a category order and frontmatter to the
  generated `INDEX.md`; unset, the index is the bare listing. The generator
  and its `--check` read it themselves, so regenerate rather than edit.
  An index with `docs.index.frontmatter` is held to the schema like any page.
- **Stale drafts**: a `status: draft` document whose `last_updated` is more
  than `docs.stale_after_days` days old (180).
- **The base** for the `last_updated` check and for the documents the branch
  adds (held to the schema's `required_new` fields): `--base <ref>`, else
  `repository.base_branch`, which must resolve, else the remote's default
  branch.
- **The project type**: `service` (a deploy file such as a `Dockerfile`, a
  Compose file or a Helm chart), `library` (a published package), or
  `application` (any other build manifest), from the tracked files.
  `--type` overrides it; use it only after telling the user the detected
  type and its evidence, which the report gives.

The report (`schema: docs-report/v1`) lists each check's `status`: `ok`,
`findings`, `warnings`, `skipped` (with why) or `failed` (it could not
check). Then every finding with its file, check, severity and message, and
under `expected` each document the project type calls for, with `found` null
when it is missing. Without `--json` the same report is printed as text,
findings grouped by file.

Exit 0: no error. Exit 1: a check found an error. Exit 2: a check could not
run, or the configuration or command line is unusable, whatever the other
checks found; report the message and stop. Stale drafts, orphaned documents and missing documents are warnings and
never fail the pass.

## 2. Act on it

Work in this order, and tell the user what you changed and what you left:

1. **A `failed` check**: report it; a pass with an unchecked gate is not a
   clean pass.
2. **Frontmatter errors**: fix each value against the schema. Take a "did you
   mean" hint when it fits; never add a value to the schema to make an error
   go away unless the user asks.
3. **Index drift**: regenerate, never edit by hand:
   `bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill docs regenerate`. It reads the
   report's `root` from the configuration itself, so never type the root
   into the command. Stage `INDEX.md` and `.orphans.md` together.
4. **`last_updated` not advanced**: set it to today's date in Coordinated
   Universal Time on each document whose body changed.
5. **Scars**: hand the pages to `/jig:descar`; do not rewrite them here.
6. **Deferrals that name no item**: name the tracker item that carries the
   work, or say what is true today. Never invent an item key.
7. **Stale drafts**: list them for the user with their owners; finishing,
   promoting or archiving one is the owner's call.
8. **Missing documents**: propose a plan, one line per document, with where it
   goes and the M4 template it starts from
   ([templates](https://github.com/jig-harness/jig/tree/main/modules/M4-docs-governance/templates)).
   Create documents only after the user agrees; with nobody there to answer,
   stop and state the plan.

Run the pass again after the fixes and report the checks that are still not
`ok`.

## The gates on their own

Each gate keeps its own command line, for a hook or a CI job; their
READMEs, beside each script, give the variables, modes and exit codes, and
M4's [mappings](https://github.com/jig-harness/jig/blob/main/modules/M4-docs-governance/mappings.md)
give the CI and hook wiring:

| Gate | Script |
|------|--------|
| Frontmatter valid | `skill docs frontmatter-check` |
| Index and orphan report fresh | `skill docs generate-index`, with `--check` |
| `last_updated` advanced | `skill docs stale-last-updated` |
| Generator date stamping | [`frontmatter-stamp.ts`](https://github.com/jig-harness/jig/blob/main/packages/harness/src/skills/docs/stamp/README.md) (a library) |
| No scars in promoted docs | `skill docs check-descarring-scars` |
| A deferral names a live item | `skill docs check-deferrals` |
