# Delivery outcome check study

A change can pass its tests and live verification while the problem that
justified it persists. Live verification says the change works where it
was deployed at the merge; it does not say whether the change helped over
the weeks after. A [delivery goal](../../GLOSSARY.md#delivery-goal) captured
before the intervention, and an
[outcome check](../../GLOSSARY.md#outcome-check) read later over a
comparable comparison window, answer that without a second ledger. This
tool checks a handoff record and works through its verdict, so the
handoff is understood before a repository makes a live one.

It is **experimental and read-only**. It reads one local JSON record and
writes nothing, calls nothing outside the machine, and changes no delivery
or dispatch decision. It ships with no release and is no maturity
requirement. Its study protocol is the
[outcome check study design](../../design/outcome-check-study.md); the
practice it serves is in
[M6](../../modules/M6-feature-delivery-pipeline/README.md#where-the-delivery-goal-enters),
[M7](../../modules/M7-pr-lifecycle-review/README.md) and
[M11](../../modules/M11-process-observability/README.md).

## Usage

```sh
# A demonstration on synthetic handoff records.
bun tools/outcome-check/study.ts --scenario improved

# A handoff record written by a repository.
bun tools/outcome-check/study.ts --handoff handoff.json

# The same as JSON, asking about a later moment.
bun tools/outcome-check/study.ts --handoff handoff.json \
  --now 2026-12-12T00:00:00Z --json
```

The command prints the capture, whether an outcome check is owed, the one
outcome record, the comparable windows, the verdict and the later
reviewer's recommendation. It exits 0 with the report, 1 with the report
when the capture is invalid, and 2 for a usage error, an unreadable file or
a record that cannot be read. `--now` defaults
to now for a handoff record and to the demonstration's own moment for a
scenario.

| Option | Default | What it sets |
| --- | --- | --- |
| `--handoff <file>` | | A handoff record as JSON |
| `--scenario <name>` | | A demonstration on synthetic records: `improved`, `worse`, `inconclusive`, `changed-denominator`, `skewed`, `reopen`, `replay`, `pending`, `overdue`, `no-check` |
| `--now <instant>` | now, or the demonstration's | The moment at which a verdict is due |
| `--json` | | Print the study as JSON |

A demonstration says so in its first lines; only a handoff record says
anything about a change.

## The handoff record

A repository writes one JSON object from its own product signal. Instants
may be ISO 8601 strings or milliseconds since the epoch. It names either a
`goal` or a `noCheckOwed` reason, never both and never neither:

```json
{
  "version": 1,
  "intervention": {
    "repository": "example/app",
    "change": "pr#42",
    "at": "2026-11-01T00:00:00Z"
  },
  "goal": {
    "effect": "Checkout task completion rises",
    "scope": "checkout",
    "baseline": {
      "value": 0.62,
      "unit": "share",
      "window": {
        "from": "2026-10-01T00:00:00Z",
        "to": "2026-10-31T00:00:00Z"
      }
    },
    "direction": "increase",
    "regressionTolerance": 0.02,
    "comparisonWindow": {
      "from": "2026-11-05T00:00:00Z",
      "to": "2026-12-05T00:00:00Z"
    },
    "owner": "example/checkout-team",
    "dueDate": "2026-12-10T00:00:00Z",
    "reconsider": ["the baseline changes"]
  },
  "admission": {
    "baseline": {
      "conflictShare": 0.1,
      "validationWaitMinutes": 20,
      "completedWork": 40,
      "denominator": "merged pull requests"
    },
    "followUp": {
      "conflictShare": 0.11,
      "validationWaitMinutes": 21,
      "completedWork": 42,
      "denominator": "merged pull requests"
    }
  },
  "delivery": {
    "passed": true,
    "evidence": ["gates", "live verification"]
  },
  "observations": [
    {
      "at": "2026-11-20T00:00:00Z",
      "value": 0.67,
      "source": "live"
    }
  ],
  "findings": [],
  "review": {
    "reviewer": "independent-reviewer",
    "teams": ["example/product-review"],
    "evidence": ["outcome record", "comparison window"],
    "recommendation": "retain"
  }
}
```

A record that owes no outcome check replaces `goal` with
`"noCheckOwed": { "reason": "internal refactor with no observable product effect" }`.
A `finding` and `"recurrence": true` on a live observation mark a repeat
observation; a closed finding it names is reopened without triggering a
fix. An observation with `"source": "historical-replay"` is reported but
never settles a live obligation. A live observation without `recurrence` is
the signal's value for the whole comparison window, aggregated by the
signal's own rule: record one, since more than one prevents a verdict.
Nothing observed after `--now` is read. `delivery` may be omitted; when present,
its passing is reported separately from the outcome.

Of the three overlap-aware admission measures, a missing value is `null`.
An outcome check is comparable only when the windows do not overlap, both
windows report the three measures (a share from 0 to 1, waits of zero or
more, a whole count of completed work), the completed-work denominator is
the same name in both, the conflict share is within 0.05, and the window
length, completed work and validation waits are each within 25% of the
baseline window. A missing or changed denominator, or any other
incomparable window, prevents a verdict.

## What it reports

- **Capture**: every required field is present and the windows fall on the
  right sides of the intervention, or a reason no outcome check is owed is
  stated. When the record was written is reported as unverified: it carries
  no capture time.
- **The outcome record**: a simulated link keyed by the repository and the
  change identity; a replay within the run adds no second record. No
  Procedures store is read or written.
- **The verdict**: pending or overdue without a live observation, or
  improved (movement in the expected direction beyond tolerance), regressed
  (movement the wrong way beyond tolerance) or inconclusive (within
  tolerance of the baseline, or prevented by incomparable windows or more
  than one live value) after a comparable comparison window. A historical
  replay never settles a live obligation.
- **Reopened findings**: a closed finding a repeat observation names,
  with no fix triggered.
- **The reviewer's recommendation**: the retain, revisit or revert that a
  reviewer recorded in `recommendation` with evidence (free text, at least
  one). It compares `reviewer`, optional `review.teams`, and `goal.owner`
  after ignoring case, leading at signs, and surrounding whitespace. A
  match refutes independence. A team entry must still have a name after
  normalization. Because this local tool consults no directory to verify
  team membership or aliases, independence is reported as unverified when
  no conflict is found. The action the verdict alone suggests is shown
  separately. The study never reverses a change automatically.

## Layout

| File | Role |
| --- | --- |
| `admission.ts` | Comparable windows: impossible or missing measures, a changed denominator, overlapping or unequal windows, shifted workload |
| `handoff.ts` | The delivery goal's capture, the no-check reason and the one outcome record link |
| `verdict.ts` | Pending, overdue, improved, regressed or inconclusive; historical replay; reopened findings |
| `review.ts` | An independent reviewer's retain, revisit or revert recommendation, never automatic |
| `record.ts` | Reads a handoff record from JSON and names a malformed field |
| `scenarios.ts` | The demonstrations on synthetic records |
| `report.ts`, `study.ts` | The text report and the command |

The tests sit beside the files (`bun test tools/outcome-check`), on
synthetic records only.
