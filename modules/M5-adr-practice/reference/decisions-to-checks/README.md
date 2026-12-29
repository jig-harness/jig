# Decisions-become-checks

Prose ADRs don't self-enforce. A decision written a year ago is silently
violated by code written today, because nobody re-reads 80 decision records
before each change. The fix is to distill the *pattern-checkable* part of each
ADR into a machine-readable rule and let a gate enforce it — turning "we decided
X" into "CI enforces X".

The rules live in data ([`../../templates/adr-rules.yaml`](../../templates/adr-rules.yaml)),
each citing the ADR it derives from, and [`adr-rules-check.ts`](adr-rules-check.ts)
is a **generic interpreter** of that catalog — never one hand-written script
per rule, which is exactly what a rules catalog exists to avoid.

## The two rule shapes

- **deny-on-match** — a `pattern` that must not appear. A matching line is a
  violation (a forbidden construct: "use the structured logger, not
  `console.log`").
- **require-nearby** — a `pattern` that must be accompanied by a `follow_check`
  pattern on the same line or within the next `WINDOW` lines (default 2). A `pattern` match *without* the companion is a
  violation (a required companion is missing: "every `fetch(` passes a
  timeout"). This is the allow/require inversion.

Each rule carries `exclude` globs (where it's silent, e.g. tests) and a
`severity`: `critical` fails the check; `warning`/`info` report but pass, unless
`STRICT=1` promotes everything to blocking. A severity outside those three is
refused with the could-not-check exit code, never read as a warning.

## Usage

```sh
# check specific files (in a hook/CI, the staged/changed code files)
list="$(mktemp)" &&
  git diff --cached --name-only -z --no-renames --diff-filter=ACMT > "$list" &&
  RULES=.adr-rules.yaml xargs -0 bun adr-rules-check.ts < "$list"

# fail on warnings too
STRICT=1 RULES=.adr-rules.yaml bun adr-rules-check.ts <files...>
```

`RULES` names the catalog (default `.adr-rules.yaml`). Exit codes: 0 no
blocking violation, 1 a `critical` violation (or any violation under
`STRICT=1`), 2 could not check: a rules file it cannot read, one with no
`pattern_rules` list or no rules, a rule without a `pattern`, an unknown field
or severity, an invalid pattern, or a named file that does not exist unless
the change deletes it (git shows the path deleted in the staged or unstaged
change). With no files given it still reads and checks the catalog, and a pass
reports how many rules and files it read. Binary files are skipped for
deny-on-match rules. The interpreter reads `pattern_rules` line by line rather
than through a YAML parser, so keep each field on one line in the shape the
template shows; a field it does not know is refused rather than ignored.

The file list goes through a file, so a failed `git diff` stops the hook
instead of passing the checker no files, and NUL-delimited, so a name with
spaces or glob characters stays one argument. The checker reads each named
file from the working tree, so an unstaged edit can differ from the staged
content; CI checks the committed tree.

The checker imports the shared could-not-check helper by a path relative to
its own file (`../../../../lib/findings.ts`). Run it from a Jig checkout
pinned to one commit, as the [mappings](../../mappings.md) recipes do, or keep
that layout in a vendored copy: `lib/` and this directory at
`modules/M5-adr-practice/reference/decisions-to-checks/`.

Wire it into pre-commit over the changed code files (fast feedback) and into CI
as the authority (see [`../../mappings.md`](../../mappings.md)).

## Scope and honesty about greps

This is deliberately a **grep-tier** gate: cheap, transparent, and good enough
for the pattern-matchable subset of decisions. It is not a linter or a type
checker — it does not parse code, so it will have false positives (a `pattern`
inside a comment or string) and false negatives. Two consequences:

- Keep patterns tight and use `exclude` to carve out where a rule is noise.
- Decisions that need real language understanding ("this endpoint must be
  authorized") are **not** for this tier — they belong with the review harness
  ([M7](../../../M7-pr-lifecycle-review/)) and are left out of `adr-rules.yaml`
  on purpose.

The interpreter ships with a self-test proving both rule shapes, the excludes,
and severity handling still work — a rule gate that silently stops matching is
worse than none.

## Files

| File | Role |
|------|------|
| `adr-rules-check.ts` | the generic interpreter (deny-on-match + require-nearby) |
| `adr-rules-check.test.ts` | paired self-test |
| `fixtures/adr-rules.yaml` | the example rules catalog the test runs against |
| `fixtures/clean/`, `fixtures/bad/` | code that passes / trips each rule shape |
