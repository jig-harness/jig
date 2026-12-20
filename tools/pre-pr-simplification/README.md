# Pre-PR simplification and fresh-reader comprehension study

Semantic review can catch a defect while overlooking duplicated state,
unnecessary indirection or an abstraction with no second use. A reviewer who
already knows the author's reasoning can also miss that the mechanism is hard
for another maintainer to follow. This tool runs a repeatable local comparison
between ordinary semantic review and an advisory pre-pull-request
simplification challenge, and independently tests whether a fresh reader can
explain ownership, the critical state transition and failure recovery from the
artifact and its local explanation alone.

It is **experimental, advisory and read-only**. It reads local files, writes
nothing, makes no model or forge calls, and changes no review requirement,
maturity level, publishing rule or merge policy. Mandatory rewrites, aesthetic
scoring, automatic blocking and pull request description accuracy are out of
scope (comparing a diff against the author's description belongs to the
[blind reading study](../blind-reading/README.md)). Its full protocol is in
[design/pre-pr-simplification-study.md](../../design/pre-pr-simplification-study.md),
and the practice it serves is in
[M7's self-review guidance](../../modules/M7-pr-lifecycle-review/README.md#help-the-next-person-take-responsibility-for-the-change).

## Where the review lens contract fits

The simplification challenge uses Jig's
[review lens](../../GLOSSARY.md#review-lens) contract directly:

- `lenses/LENS-001-simplification.md` follows the repository lens format
  validated by `packages/harness/src/shared/review-lenses/lens-file.ts` (`parseLens`).
- `study.ts --lens-views` runs `selectLens` and `lensBrief` to produce the
  simplification brief on matching diffs.
- `findings.ts` applies `rate()` from `lens-verdict.ts` so every finding stays
  advisory (capped at `WARNING`, never automatic blocking) and any finding
  lacking verified evidence drops to `INFO`.

The fresh-reader comprehension test does **not** use the finding-oriented lens
contract. Instead of asking for defects, it builds a whitelisted packet that
withholds the author's narrative and prior reviewer conclusions, asks three
fixed mechanism questions, and checks each answer against independently
established facts.

## Replay the local examples

The checked-in synthetic examples under `examples/` include all four required
controls (`redundant-state`, `avoidable-abstraction`, `necessary-complexity`,
`style-only`) alongside three ordinary changes:

```sh
# Replay the checked-in local examples end to end.
bun tools/pre-pr-simplification/study.ts \
  --cases tools/pre-pr-simplification/examples/cases.jsonl \
  --findings tools/pre-pr-simplification/examples/findings.jsonl \
  --explanations tools/pre-pr-simplification/examples/explanations.jsonl \
  --verdicts tools/pre-pr-simplification/examples/verdicts.jsonl \
  --attempts tools/pre-pr-simplification/examples/attempts.jsonl \
  --limits tools/pre-pr-simplification/examples/limits.json \
  --kind demonstration

# Inspect the whitelisted fresh-reader packets (author narrative and prior conclusions withheld).
bun tools/pre-pr-simplification/study.ts \
  --cases tools/pre-pr-simplification/examples/cases.jsonl \
  --reader-packets

# Inspect ordinary and review-lens simplification views (LENS-001@1).
bun tools/pre-pr-simplification/study.ts \
  --cases tools/pre-pr-simplification/examples/cases.jsonl \
  --lens-views

# Print the unlabeled, shuffled grading packet (arm, controlKind and readerKind stripped).
bun tools/pre-pr-simplification/study.ts \
  --cases tools/pre-pr-simplification/examples/cases.jsonl \
  --findings tools/pre-pr-simplification/examples/findings.jsonl \
  --explanations tools/pre-pr-simplification/examples/explanations.jsonl \
  --grading-packet

# Run the built-in synthetic demonstrations: trial-warranted, lost-guarantee or withheld.
bun tools/pre-pr-simplification/study.ts --scenario trial-warranted
bun tools/pre-pr-simplification/study.ts --scenario lost-guarantee
bun tools/pre-pr-simplification/study.ts --scenario withheld
```

Run the unit and CLI tests (including positive and negative controls,
guarantee-rejection checks and malformed-input failures):

```sh
bun test tools/pre-pr-simplification/
```

## Options

| Option | Default | What it sets |
| --- | --- | --- |
| `--cases <file>` | | Frozen changes, one JSON object per line |
| `--findings <file>` | | Simplification findings from `ordinary` and `self-review` arms (JSONL) |
| `--explanations <file>` | | Fresh-reader explanations bound to their packet SHA-256 digest (JSONL) |
| `--verdicts <file>` | | Independent grader verdicts for shuffled entries (JSONL) |
| `--attempts <file>` | | Run attempts with `stage`, `status`, `latencyMs` and `cost` (JSONL) |
| `--limits <file>` | | Predeclared decision limits fixed before scoring (JSON) |
| `--lens <file>` | `lenses/LENS-001-simplification.md` | Repository lens file parsed via Jig's review-lens contract |
| `--reader-packets` | | Print whitelisted fresh-reader packets and exit |
| `--lens-views` | | Print ordinary and review-lens self-review views and exit |
| `--grading-packet` | | Print the unlabeled shuffled grading packet and exit |
| `--kind <kind>` | `observation` | Whether supplied inputs are frozen repository changes (`observation`) or synthetic examples (`demonstration`) |
| `--scenario <name>` | | Synthetic demonstration: `trial-warranted`, `lost-guarantee` or `withheld` |
| `--context-lines <n>` | `10` | Context lines around each diff hunk, within the byte cap |
| `--context-bytes <n>` | `40000` | Maximum bytes for bounded code context and local explanations |
| `--seed <n>` | `1` | Deterministic shuffle seed for the grading packet |
| `--json` | | Print the report as JSON |

It exits `0` on success and `2` on usage errors, unreadable files or invalid
review lenses.

## Simplification and comprehension rules

- **Concrete burden and smaller alternative.** Every simplification finding
  must identify a concrete burden, propose a concrete smaller alternative, cite
  grounded `path:line` anchors in the diff or bounded context, and explicitly
  check four guarantee dimensions: `behaviour`, `recovery`, `observability` and
  `performance` (`not-applicable` is allowed for performance with a note;
  `not-checked` is incomplete).
- **Shortcuts and shorter diffs.** Any shortcut that changes a guarantee is
  rejected and counted under `lostGuarantees`. A style-only alternative or a
  shorter diff alone earns no credit and counts as a false alarm, even if a
  grader mistakenly marks it valid.
- **Fresh-reader isolation.** The fresh-reader packet is built by whitelist
  from the artifact (diff and bounded context) and its local explanation only.
  Author narrative, prior reviewer conclusions, issue text, control labels,
  guarantees and established facts never enter it. Explanations are bound to
  the packet's SHA-256 digest and refused if the digest does not match.
- **Model proxies vs measured human comprehension.** Every explanation names
  `readerKind` (`model-proxy` or `human`). Both are reported in separate
  buckets and never pooled. When zero human readers are observed, the report
  states explicitly that model-proxy answers cannot stand in for measured human
  comprehension.

## When a broader trial is warranted

The study compares ordinary changes separately from the four control classes
against predeclared limits:

- **`warrant-broader-trial`** — complete ordinary sample meets the minimum,
  grading finished within cost and latency limits, unknown verdicts do not
  outnumber decisive verdicts, valid simplification additions meet the minimum,
  lost guarantees and false alarms stay within tolerance, every positive
  control is caught, zero negative controls are violated, and explanation
  errors on simplified mechanisms do not exceed baseline tolerance. If only
  model-proxy readers were run, the report flags that a broader trial must
  measure human comprehension.
- **`leave-ordinary-review-alone`** — a settled negative result when
  simplification loses guarantees, introduces intolerable false alarms, misses
  a positive control, fails a negative control, raises explanation errors, or
  adds too few valid simplifications.
- **`withhold-judgement`** — insufficient sample, failed grading, cost or
  latency overrun, or more unknown verdicts than decisive verdicts.

## Layout

| File | Role |
| --- | --- |
| `lenses/LENS-001-simplification.md` | Experimental repository lens using Jig's review-lens contract |
| `cases.ts` | Freezes and validates cases, controls, missing evidence and diff lines |
| `packet.ts` | Builds whitelisted fresh-reader packets, ordinary views and lens briefs |
| `findings.ts` | Validates simplification findings, guarantee checks and packet-bound explanations |
| `shuffle.ts` | Merges equivalent findings and builds unlabeled, deterministically shuffled grading packets |
| `comprehension.ts` | Fresh-reader comprehension scoring (model-proxy vs human) and cost/attempt accounting |
| `grade.ts` | Independent grading, guarantee rejection, control calibration and outcomes |
| `report.ts` | Plain-language text and JSON reports |
| `synthetic.ts` | Synthetic frozen changes covering all four controls plus ordinary cases |
| `scenarios.ts` | Built-in `trial-warranted`, `lost-guarantee` and `withheld` demonstrations |
| `examples/` | Checked-in frozen JSONL/JSON files for one-command local replay |
| `study.ts` | Read-only command-line entry point |
