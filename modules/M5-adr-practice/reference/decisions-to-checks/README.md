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

Run the checker from a pinned Jig checkout. To copy just the runtime, keep
`adr-rules-check.ts` in `modules/M5-adr-practice/reference/decisions-to-checks/`
and copy `plugin/shared/adr-rule-fields.ts`, `lib/findings.ts`, `lib/vendor/js-yaml.mjs` and
`lib/vendor/js-yaml.LICENSE` under the same root. Include
`lib/vendor/js-yaml.d.mts` for type checking.

From your repository root, set `JIG` to that checkout or copy. This hook
checks the working-tree contents of staged names under `src/`. Adjust that
path to your code. An unstaged edit can differ from what you commit, so
also check the committed tree in [CI](../../mappings.md).

```sh
set -e
list="$(mktemp)"
trap 'rm -f "$list"' EXIT
git diff --cached --name-only -z --no-renames --diff-filter=ACMT -- src/ > "$list"
RULES=.adr-rules.yaml xargs -0 bun "$JIG/modules/M5-adr-practice/reference/decisions-to-checks/adr-rules-check.ts" < "$list"
```

`RULES` defaults to `.adr-rules.yaml`. Use the template's keys and a nonempty
`pattern_rules` list. Each rule needs a unique text `id` and a text `pattern`.
An omitted severity means `warning`. Write `exclude` as a list of globs.
The reader uses YAML, so put regexes in single quotes. For example, `'[0-9]'`
is text and `[0-9]` is a list. Quote patterns containing backslashes or
literal ` #` too. Keep each `pattern` and exclusion on one line. A parsed
line break, even a trailing newline from a YAML block, gives exit 2.

The checker and the authoring validator share field names. Alongside the
template fields you can keep `adr_summaries`, other `*_rules` lists such
as `semantic_rules`, and `tier`, `implementation`, `detector` or
`pattern_<name>` on a pattern rule. This checker enforces only
`pattern_rules` and still needs each rule's `pattern`. Set `interpreter: yaml`
at the top level to tell the authoring validator to skip its default
compatibility check for older line readers.

- Exit 0 reports the rules and files read. The checker validates the catalog
  even with zero files. It skips binary contents for deny-on-match rules.
- Exit 1 reports a blocking violation.
- Exit 2 means the checker could not read the catalog or a named file, or
  found invalid YAML, duplicate keys or IDs, no rules, an unknown field or
  severity, or a missing or invalid pattern. It skips a missing path only
  when Git shows that exact file deleted between `HEAD` and the working tree.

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
