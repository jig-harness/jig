# capacity

**What problem this solves.** A host that runs the
[dispatcher](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) on
several accounts spends tokens and agent-hours on many stages at once:
pickups, drive re-arms, follow-ups, steward passes, epic acceptance, takeovers, a person's
own sessions, an external reviewer. Without a measurement, choosing which
plans to hold, or how much more development work the accounts would carry,
is a guess: the facts are spread across the dispatcher's state, its tick
receipts, the machine file and every session's transcript, and a model
asked to read the transcripts reads them differently each time.

**What it looks like with it.** `jig dispatch capacity` reads those
records the same way every time and prints one report, the
[capacity snapshot](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md); `/jig:capacity` turns the report into an offline
page where a person scales development throughput and edits the account
mix, against the [plan catalog](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)'s prices, seat limits and terms and a
budget.

The agent's steps are in [SKILL.md](SKILL.md).

## The command

```text
jig dispatch capacity [--days N] [--ai-review-db PATH]... [--json]
```

- `--days`: the window, ending now; 14 by default.
- `--ai-review-db`: an external reviewer's
  [review-usage export](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), repeatable; its schema is in
  [the reference](references/review-usage-schema.md).
- `--json`: the `capacity-snapshot/v1` report; without it, a summary.

It exits 0 with the report, 1 when an input it cannot do without did not
read (the message names it), 2 on a command line it cannot act on. An
input it can do without (a receipt, a launch record, a startup row, a
session file or directory) is left out, or a session file partly read, and
counted in the report's `unread`. Standard error names the first five with
their path and cause and then how many more there were; no flag prints them
all, and a program that imports the collector is handed each one. A review
left out of an export is counted per export (`rowsLeftOut`) and not named.
It is read-only: the
state database is opened read-only, the dispatcher's walls are read
without removing a passed one, and no call leaves the machine. The
collector is a function another program can import:
`collectCapacity` in `plugin/dispatch/lib/capacity-collect.ts`.

### Where the numbers come from

| Number | Source |
| --- | --- |
| Launches, agent-hours a day | the launch records in the dispatcher's state database: each launch's start and recorded end, clipped to the window. A launch with no recorded end that started over two days before the window is not counted |
| Safety ceiling, wall, manual 0 | the tick receipts' account weights: the share of ticks whose reason said the account was at its safety ceiling, walled, or weighted 0 |
| Startup fault | the state database's account startup rows: a sign-in or startup-breaker fault and the quick deaths since the account last worked |
| Quota reading | the newest reading the account's program recorded in its own session files (Codex records its rate limits there), or, for a provider account whose usage windows the dispatcher reads before a launch (OpenCode Go), the windows it last kept that were read within the report's window and have not reset; and a wall the dispatcher recorded that still stands |
| Spend in the quota window | the account's tokens from when the reading's weekly window opened (its reset less a week) to the reading; unknown when the window has closed since, opened before the report's window, there is no weekly reading, or its program's sessions are not read. Marked incomplete, a floor, when a session in a shared store that no launch names spent in that window, or the account's session files did not all read. It counts this host's sessions only |
| [Token anatomy](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), models | each session file the account's [agent harness](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) lists, read through its optional `telemetry` operation from [ADR-0026](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0026-the-agent-harness-is-an-interface.md) |
| [Coupling ratios](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), concurrency | the launch records: each stage's launches per pickup, and how many launches ran at once, sampled every 5 minutes |
| `ai-review` | the review-usage exports given |
| `workers` | the `jig worker` telemetry file, `telemetry.jsonl` in the `workers` directory beside the dispatcher's state directory (`~/.local/state/jig/workers/`): one record per brief, read for the briefs whose time falls in the window |

A session's tokens go to the stage of the launch that names it (a pickup's
or follow-up's own session, a drive's round passes, with their subagents,
and a Codex subagent's rollout (the session file Codex writes), which names the session it was started
from); a session on a dispatch account that no launch names is
`interactive`. Where several launches name one session, each request goes
to the latest of them started by its time. Where
several accounts' directories share one session store, a session counts
toward its launch's account, and an unlaunched one toward no account. A
harness that keeps its sessions where no file names them (OpenCode keeps
them in a database) leaves the account's tokens unread, and the report says
so (`telemetryGap`); its launches and hours still count. A listing that
reached its bound on entries says `truncated`.

### The report

`capacity-snapshot/v1`, a JSON object. A field may be added; a change to an
existing one is a new schema.

| Field | What it holds |
| --- | --- |
| `window` | `since`, `until`, `days` |
| `accounts[]` | `name`, `harness`, `launches`, `agentHoursPerDay`, `tokens`, `ticks`, `safetyCeilingPct`, `wallHitPct`, `manualZeroPct`, `startup`, `quota` (`reading`, `wall`, `spentInWindow`, `spendGap`), `telemetryGap` |
| `stages[]` | `stage` (`pickup`, `rearm`, `followup`, `steward`, `takeover`, `interactive`, `epic-accept` when present, `ai-review` with `tier`), `launches`, `sessions`, `launchesWithoutUsage`, `tokens`, `cacheHitPct`, `models[]` (`model`, `tier`, `tokens`, `sharePct`) |
| `reviewSources[]` | each export's `source`, `reviews`, `rowsLeftOut` |
| `coupling` | `pickups`, `rearmPerPickup`, `followupPerPickup`, `takeoverPerPickup`, `reviewPerPickup`, `concurrency` (`p50` to `p99`, `max`), `openLaunches` |
| `findings[]` | `kind`, `subject`, `model`, `valuePct`, `thresholdPct` |
| `unread` | receipts, launch records, startup rows and session files or directories that did not read |
| `workers` | present when `jig worker` briefs ran in the window, or the file left lines out that it could not count (or the telemetry file did not read): `telemetry` (`read`, or `unreadable` and nothing else), `total`, `roles[]` (with `role`), `models[]` (with `account`, `provider`, `model`, `tier`), `recordsLeftOut`; each group holds `briefs`, `outcomes` (`ok`, `blocked`, `failed`, `timeout`, `refused`), `usage` (`complete`, `partial`, `unavailable`), `tokens` (`input`, `cacheWrite`, `cacheRead`, `output`), `costMicros`, `pricedBriefs`, `wallMs` |

The check before it prints refuses a field the schema does not name, at
any level. `tokens` is a token anatomy:
`uncached`, `cacheWrite`, `cacheRead`, `output` (reasoning left out) and
`reasoning`. A model's `tier` is its M0 tier from Jig's model families, or
`null` for a model outside them.

`workers` reports what `jig worker` briefs spent and how they ended,
grouped by role and by account, provider and model. It stands beside the
stages and accounts and is never added to them: a brief is counted from its
telemetry record alone, never again from the `pass_usage` row the worker
also writes, and a brief run on a dispatch account whose session files the
report reads may appear in that account's `interactive` tokens too, so add
the two only knowing that. A worker token count is the sum over the briefs
that reported it, and `null` when none did; a group whose `usage` is not all
`complete` has a total that is a floor. `costMicros` is in millionths of a
US dollar over the `pricedBriefs`, and `null` when no brief was priced. A
line of the file in the window that cannot be counted as a worker brief is
left out and counted in `recordsLeftOut`, and named on standard error like
any other input left out; so is a line whose time does not read, which may be in the
window. An absent file, or one with nothing in the window, leaves `workers`
out, so such a report is the one an earlier release made; a file that is
there and does not read makes it `{"telemetry": "unreadable"}`.
A reader of an earlier release refuses a report that carries `workers`
(its check refuses a field it does not name); render such a report with
this release or later.

The findings:

- `frontier-on-mechanical-stage`: a strategic or judgment model has at
  least 10% of the tokens of `followup` or `steward`;
- `safety-ceiling-outage`: an account was at its safety ceiling in more
  than 40% of ticks;
- `low-cache-hit`: a stage read under 50% of at least a million input
  tokens from the cache.

### What it never carries

Counts, durations, times, stage and account names, an export's `source`
name, model identifiers and numeric utilization only. Every string in the report has one of a few
shapes the report's check enforces before anything prints it; a model name
without a model identifier's shape, not starting (after a known provider
prefix) with a known model family, or shaped like a credential (`sk-…`, a
cloud access key id, a long unbroken run of letters and digits), is
`unrecognised`, and a review export's `source` cannot hold an `@`. No prompt
or file content is read into the report. The checks on names read their
form only: text written as a model name or an export's `source`, such as
`claude-` followed by a private word, passes them, so do not publish a
report or page without reading its names.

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
- **Incomplete**: what the report could not read, when anything; the
  scenario's results are then marked partial.
- **Worker briefs**: when the report has a `workers` section, its roles and
  models with their outcomes, tokens and cost, beside the stages and
  outside the scenario; a dash is a count no brief reported.
- **Scenario**: a development multiplier (0.75× to 2.5×) multiplies the
  measured tokens of pickups and of the stages a pickup brings (re-arms,
  follow-ups, takeovers, reviews), and holds steward, epic acceptance and interactive work
  as measured. Each tier's demand is served only by the plans that cover
  it, flat-rate plans first, and work is assumed to move between the models
  of a tier (unclassified work to any plan with accounts, which the page
  says when it happens); a per-token plan's cost prices its tokens at the
  whole report's mix of cached and uncached input, an approximation; the page shows each tier's surplus or deficit, the largest
  multiplier the mix sustains, in hundredths, and the bottleneck above it:
  the plans whose capacity runs out, the tier of the work filling most of
  them and the stage bringing most of that work. Where a plan of unknown
  weekly tokens could raise the multiplier, it is shown as a lower bound,
  the bottleneck as unknown, and a deficit that plan could reduce as an
  upper bound.
- **Starting mix**: each account on the plan the catalog names for it.
  Where neither the catalog nor the user gives a plan's weekly tokens, an
  account with a weekly quota reading gets an estimate: its spend in that
  window over the share the reading says is used, unknown under 5%. The
  share covers the account's use everywhere and the spend only this host's,
  so every estimate is shown as "at least". Where some usage was not read,
  demand is at least what is shown and the multiplier at most, or unknown
  where unknown capacity could raise it too.
- **Guardrails**: the monthly cost against a budget, a plan's seat limit
  per person and the terms its vendor states, an account holding most of a
  tier's capacity, and the catalog's [traps](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) for a model on a plan.

### The catalog

`catalog/plans.yaml` holds the plans the simulator offers, each price and
term with the page it was read from and the day; `null` where the page
did not state it. The machine's `~/.jig/capacity-plans.yaml` (or
`--catalog`) replaces a plan or trap by id, adds others, can drop the
shipped ones (`replace_defaults: true`), and names each dispatch account's
plan (`accounts`). A field of the wrong shape refuses the file, naming the
field. The [configuration reference](../../CONFIGURATION.md#the-capacity-plan-catalog)
lists the fields.
