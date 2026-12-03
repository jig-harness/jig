# capacity

**What problem this solves.** A host that runs the
[dispatcher](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) on
several accounts spends tokens and agent-hours on many stages at once:
pickups, drive re-arms, follow-ups, steward passes, takeovers, a person's
own sessions, an external reviewer. Without a measurement, choosing which
plans to hold, or how much more development work the accounts would carry,
is a guess: the facts are spread across the dispatcher's state, its tick
receipts, the machine file and every session's transcript, and a model
asked to read the transcripts reads them differently each time.

**What it looks like with it.** `jig dispatch capacity` reads those
records the same way every time and prints one report; `/jig:capacity`
turns the report into an offline page where a person scales development
throughput and edits the account mix, against plan prices, seat limits and
a budget.

The agent's steps are in [SKILL.md](SKILL.md).

## The command

```text
jig dispatch capacity [--days N] [--ai-review-db PATH]... [--json]
```

- `--days`: the window, ending now; 14 by default.
- `--ai-review-db`: an external reviewer's
  [review-usage export](references/review-usage-schema.md), repeatable.
- `--json`: the `capacity-snapshot/v1` report; without it, a summary.

It exits 0 with the report, 1 when an input did not read (the message
names it), 2 on a command line it cannot act on. It is read-only: the
state database is opened read-only, the dispatcher's walls are read
without removing a passed one, and no call leaves the machine. The
collector is a function another program can import:
`collectCapacity` in `plugin/dispatch/lib/capacity-collect.ts`.

### Where the numbers come from

| Number | Source |
| --- | --- |
| Launches, agent-hours a day | the launch records in the dispatcher's state database: each launch's start and recorded end, clipped to the window |
| Safety ceiling, wall, manual 0 | the tick receipts' account weights: the share of ticks whose reason said the account was at its safety ceiling, walled, or weighted 0 |
| Startup fault | the state database's account startup rows: a sign-in or startup-breaker fault and the quick deaths since the account last worked |
| Quota reading | the newest reading the account's program recorded in its own session files (Codex records its rate limits there), and a wall the dispatcher recorded that still stands |
| Token anatomy, models | each session file the account's agent harness lists, read through its `telemetry` operation ([ADR-0026](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0026-the-agent-harness-is-an-interface.md)) |
| Coupling, concurrency | the launch records: each stage's launches per pickup, and how many launches ran at once, sampled every 5 minutes |
| `ai-review` | the review-usage exports given |

A session's tokens go to the stage of the launch that names it (a pickup's
or follow-up's own session, a drive's round passes, with their subagents);
a session on a dispatch account that no launch names is `interactive`. Where
several accounts' directories share one session store, a session counts
toward its launch's account, and an unlaunched one toward no account. A
harness that keeps its sessions where no file names them (OpenCode keeps
them in a database) leaves the account's tokens unread, and the report says
so (`telemetryGap`); its launches and hours still count.

### The report

`capacity-snapshot/v1`, a JSON object. A field may be added; a change to an
existing one is a new schema.

| Field | What it holds |
| --- | --- |
| `window` | `since`, `until`, `days` |
| `accounts[]` | `name`, `harness`, `launches`, `agentHoursPerDay`, `tokens`, `ticks`, `safetyCeilingPct`, `wallHitPct`, `manualZeroPct`, `startup`, `quota` (`reading`, `wall`), `telemetryGap` |
| `stages[]` | `stage` (`pickup`, `rearm`, `followup`, `steward`, `takeover`, `interactive`, `ai-review` with `tier`), `launches`, `sessions`, `launchesWithoutUsage`, `tokens`, `cacheHitPct`, `models[]` (`model`, `tier`, `tokens`, `sharePct`) |
| `reviewSources[]` | each export's `source`, `reviews`, `rowsLeftOut` |
| `coupling` | `pickups`, `rearmPerPickup`, `followupPerPickup`, `takeoverPerPickup`, `reviewPerPickup`, `concurrency` (`p50` to `p99`, `max`), `openLaunches` |
| `findings[]` | `kind`, `subject`, `model`, `valuePct`, `thresholdPct` |
| `unread` | receipts, launch records and session files that did not read |

`tokens` is a [token anatomy](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md):
`uncached`, `cacheWrite`, `cacheRead`, `output` (reasoning left out) and
`reasoning`. A model's `tier` is its M0 tier from Jig's model families, or
`null` for a model outside them.

The findings:

- `frontier-on-mechanical-stage`: a strategic or judgment model has at
  least 10% of the tokens of `followup` or `steward`;
- `safety-ceiling-outage`: an account was at its safety ceiling in more
  than 40% of ticks;
- `low-cache-hit`: a stage read under 50% of at least a million input
  tokens from the cache.

### What it never carries

Counts, durations, times, stage and account names, model identifiers and
numeric utilization only. Every string in the report has one of a few
shapes the report's check enforces before anything prints it; a model name
without a model identifier's shape is `unrecognised`. No prompt, file
content or credential from a transcript or an export reaches the report or
the page.

## The simulator

`bun "<skill-dir>/scripts/capacity.ts"`, with `--days`, `--ai-review-db`,
`--snapshot`, `--catalog`, `--currency` and `--out`, writes
`.context/capacity/capacity.html` (keep `.context/` out of version
control). The page is self-contained: no network, no storage; it follows
the reader's light or dark theme and fits a phone. Its arithmetic is
`scripts/lib/simulate.ts` itself, inlined when the page is written, which
the tests run.

- **Workload anatomy**: each stage's tokens by what they bill as, its cache
  hit and its model tiers.
- **Scenario**: a development multiplier (0.75× to 2.5×) scales the
  stages a pickup brings (re-arms, follow-ups, takeovers, reviews) by the
  measured ratios and holds steward and interactive work. Each tier's
  demand is served only by the plans that cover it; the page shows each
  tier's surplus or deficit, the largest multiplier the mix sustains and
  the bottleneck above it.
- **Guardrails**: the monthly cost against a budget, a plan's seat limit
  per person and the terms its vendor states, an account holding most of a
  tier's capacity, and the catalog's traps for a model on a plan.

### The catalog

`catalog/plans.yaml` holds the plans the simulator offers, each price and
term with the page it was read from and the day; `null` where the page
did not state it. The machine's `~/.jig/capacity-plans.yaml` (or
`--catalog`) replaces a plan or trap by id, adds others, can drop the
shipped ones (`replace_defaults: true`), and names each dispatch account's
plan (`accounts`). A field of the wrong shape refuses the file, naming the
field. The [configuration reference](../../CONFIGURATION.md#the-capacity-plan-catalog)
lists the fields.
