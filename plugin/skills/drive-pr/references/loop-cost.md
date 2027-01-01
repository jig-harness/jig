# drive-pr: what the loop cost

## Contents

- [What the loop cost](#what-the-loop-cost)
  - [Defect escape — did anything we declined come back?](#defect-escape--did-anything-we-declined-come-back)
  - [Change growth — is the change growing after review begins?](#change-growth--is-the-change-growing-after-review-begins)
  - [The whole program — is the delivery process bending the curves?](#the-whole-program--is-the-delivery-process-bending-the-curves)
  - [Ceremony versus progress — is the loop still producing product?](#ceremony-versus-progress--is-the-loop-still-producing-product)

The loop-cost reports, and the questions they answer. [`SKILL.md`](../SKILL.md) links here. Commands write this skill's directory, the one holding `SKILL.md`, as `<skill-dir>`: replace it with that absolute path before running one.

## What the loop cost

**judgment** — Interpret the measurements and their limits; keep the defect-escape anchor whenever reporting economy figures.

This section and its subsections are the drive's share of
[M11 — Process observability](https://github.com/jig-harness/jig/blob/main/modules/M11-process-observability/README.md):
measuring the delivery process itself, not the product.

**Every recall-reducing dial in the triage rubric (the materiality bar, the
decline ladder) is tuned blind until something measures it, and this is the
instrument that does.** An accepted share of, say, 88% reads as "the materiality bar
is not biting"; the same number reads equally well as "the reviewers were
precise and the fixes were needed". Neither reading may be preferred without a
baseline.

**Policy: convergence-speed numbers are never reported without the
paired defect-escape anchor.** Every economy block below ends with a
`defect-escape anchor` line — the recorded, human-adjudicated escape figure
and its measurement window, or an explicit "unmeasured for a current window"
marker when none applies. Never silently absent. A speed number read alone
invites optimizing convergence speed at the expense of escaped defects — see
§ Defect escape below for what the figure means and
`harness:skills/drive-pr/lib/escape-baseline.ts` for how it is
resolved. Any other surface reporting these economy figures points at this
paragraph rather than restating the rule.

`drive.ts` prints a loop-economy block on every terminal exit that means the
drive is over — converged, `--max-rounds` exhausted, HITL-parked. Get it for any
PR, driven or not, at any time:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr loop-metrics [PR] [--json] [--grounds-act-below <percent> --grounds-min-claims <n>]
```

```
── loop economy — PR #42 (MERGED) ──
  rounds     23 distinct heads reviewed by a bot (this clone's durable drive count: 16)
  threads    77 total — 77 bot, 0 human — 77 resolved, 0 unresolved
  outcomes   accepted 70 · rejected 3 · wont-fix 1 · deferred 2 · moot 0 · unanswered 1
             accepted share 92.1% of the 76 answered
  severity   0/77 bot findings unreadable (0.0%) — an unreadable severity leaves the decline ladder INERT for that finding
  size       opening 17+/5- over 1 commit, up to the first reviewed head d015d32ec16e
             post-review 3273+/553- over 22 commits after review started
             post-review share of authored additions: 99.5% (temporal, not causal)
  merged     net diff 2777+/45- across 2 files (net, not churn — not comparable to the churn figures above)
  grounds    2/3 severe bot findings grounded (66.7%) · 1 unreadable · 0 absent · 2 judged by the pass
             (severe = high or blocker; grounds = where, what, when and so what; inline threads and summary-only findings)
             bot-app — 2/3 severe claims grounded (66.7%) · 1 unreadable · 0 absent · 2 judged by the pass
             thresholds none declared: a measurement only (--grounds-act-below and --grounds-min-claims declare them)
  simulation (NOT applied — what the ladder would have done had ungrounded severe claims been read one severity lower):
    ladder   unavailable (no comparisons were recorded with these findings' ladder verdicts; 1 without a recorded comparison) (simulated)
  rulings    2 on severe findings · 1 against the pass · 0 not saying what the pass would have answered · 0 by the session itself
  defect-escape anchor: N/M declined findings escaped (≈X.X%), measured YYYY-MM-DD → YYYY-MM-DD — <baseline document> (policy: drive-pr references/loop-cost.md)
```

What is load-bearing about the numbers:

- **Growth is split at the moment review started, not at the first commit.** A
  driver often pushes a minimal first commit and then the real body of the work
  before any reviewer has looked; a first-commit baseline books all of that as
  post-review and indicts review for work it never asked for. The split is the
  head the earliest initiating **bot** review was submitted against.
- **The split is temporal, and the block is not a measure of what review
  caused.** A commit after the first reviewed head happened later; it is not
  thereby a commit a round demanded. Planned implementation, CI repairs,
  author-found bugs and base merges all land in the same bucket, and the sample
  carries no signal that separates them — so the quantity is named `post-review`
  and read as churn, never as review-induced work. Attributing to actual round
  transitions needs provenance this sample does not carry.
- **`opening` and `post-review` are churn; `merged` is the net diff.** They
  are different quantities and the block says so — a line added in round 2 and
  rewritten in round 9 is two additions of churn and at most one of net diff.
- **Everything is derived from the PR itself**, never from durable drive state,
  which is per-clone and dies with the worktree. The durable round
  count appears only as a cross-check when this clone still holds it.
- **The `severity` line is the ladder's own fail-open input, made visible**. `severityOf` is deliberately *narrow* — it matches
  the coloured circles rather than every emoji, because a wider
  matcher reads a severity-less title as a real severity and *arms* a ladder
  that should have stayed inert, the more dangerous direction. The cost of
  staying narrow is that a reviewer switching its glyph is a one-line change
  on their side and a silent, total ladder outage on ours: every one of that
  reviewer's findings reads `unknown`, `fail_open.inert_when_unknown` fires,
  and the only symptom is that nothing ever gets declined. So the share is
  printed on *every* terminal report, at zero as much as at 100%, and any reviewer with a
  nonzero rate is named beneath it, worst first — one at 100% carries an
  explicit outage warning. The same 100% warning is also printed at the start
  of a ready round, before its pass starts; it is a narrow best-effort alert,
  not a gate. **Read the per-author line, not the aggregate**: an
  aggregate share drifts up merely because one noisy reviewer posted more,
  whereas one reviewer jumping from ~0 to ~100% is the outage. The fix for
  that is never to widen a shape's pattern. A new login or new words in one
  of the existing shapes is an entry in `review.severity_formats`
  ([severity formats](../../../EXTENDING.md#severity-formats)); a field built
  differently (a new decoration, a new layout) is a new shape, added to
  `shared/drive/severity-formats.ts` deliberately with fixtures from the reviewer's
  real comments. Or ask the reviewer to keep the old one.

  Code-scanning threads use their linked alert's rule severity instead of a
  comment token. `review.code_scanning_severities` overrides individual alert
  levels for both triage and metrics; an unreadable alert stays `unknown`.
  Their outage warning directs you to alert access and that mapping, since
  adding a comment format cannot recover a severity the comment never states.

  The per-author line itself carries a lifetime figure and a current-round
  one — `1/5 lifetime (20.0%) · 1/1 this round (100.0%)` — because the
  lifetime figure alone cannot see the jump it exists to catch. On a
  long-running driven PR, a
  reviewer readable for the first several rounds and broken only in the
  latest one has its outage diluted by its own earlier, readable history: the
  lifetime share creeps toward the diluted number, never toward the ~100% the
  live outage actually is. `this round`
  is scoped to the author's own most recent initiating-review head — their
  current round, not the PR's — and the ⚠ outage warning and the sort order
  both key off it when it is measurable, falling back to the lifetime figure
  only when no round could be scoped at all (no review data for that author).

  **bot threads only**, hence "bot findings" in the line. A human emits no
  severity token and never had a format to lose, so every human thread reads
  `unknown` by construction — counting them would park each human at a
  permanent 100%, making the ⚠ warning a claim that is false of the person it
  names and burying the one reviewer whose rate actually moved.

  **Inline threads only** — a reviewer's summary-only findings (its sticky
  comment's own bullets, sampled separately by `summary-findings.ts`) carry
  no severity signal in this metric at all, readable or not. A format break confined to a reviewer's summary bullets
  is invisible here and can read as a flattering 0% while that reviewer's
  summary-only ladder entries go silently `unknown` — the printed block says
  so on every run rather than leaving the gap to a source comment.

The `grounds` block covers bot-started inline review threads and the
summary-only findings the reviewers' current summaries hold
(`scope: "inline-threads-and-summary"` in JSON). A carried summary entry that
restates a thread counts once. When the summaries cannot be read the scope is
`inline-threads` and the block says why. For each reviewer it prints the
grounded share of `high` and `blocker` claims, counts unreadable and absent
grounds separately, and says how many judgments came from the triaging
pass. When a matching pass judgment is unavailable, the report reads
labelled fields on the finding. A summary entry and a thread by one reviewer
at one line with one severity are read as one finding, so two different
findings there can count once.

The `rulings` line counts the rulings recorded on those severe findings, how
many went against the outcome the pass would have given, how many do not say
what that outcome was, and how many the calling session made in the review
arbiter's place. It shows what the rule that a severe finding is declined only
on a ruling costs, and how often it changes the answer.

Jig ships no threshold for acting on the share. Declare your own before you
read the replay, with `--grounds-act-below <percent>` and
`--grounds-min-claims <n>` together: the block prints them above the simulation
and applies nothing. Without them it says that none are declared.

The ladder comparison uses the
verdict and counterfactual recorded during triage under the same policy,
round and other inputs. It reports how many observed ungrounded claims
would switch from accepted to declined after one severity step and how many
lack a comparison. The structural-churn brake is not
simulated: a round's evidence holds its severity and files, not the pass's
judgment of each finding, so a replay could contradict the share above it. The counterfactual keeps unreadable findings at their claimed
severity. Recording the observations leaves every live disposition and exit
code as decided by the gate.

It is a report and nothing acts on it: no gate consumes it, no round changes
because of it, and `drive.ts` calls it best-effort — a converged drive still
exits 0 with a note in place of the block if the read fails.

### Change growth — is the change growing after review begins?

A drive can grow a small change into a subsystem round by round, and no
single round looks wrong. This replay measures how growth since the
ready-for-review head is distributed over a window of merged pull requests,
against the head at which each became ready for review, by the size budget's
counting rule with test lines reported apart. It also relates growth to
rounds spent (bot-reviewed heads) and to post-merge repair (a later merged
revert in the window naming the pull request, with its coverage).

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr growth-replay [--days N] [--until YYYY-MM-DD] [--limit N] [--json]
```

The report prints the declared thresholds first (`drive.growth_rounds`,
`drive.growth_ratio`, `drive.growth_floor_lines`), then the distribution
by grown non-test lines with its measured denominator, the share of measured
pull requests the signal would raise, its median and p90, the median rounds
spent for raised and other pull requests, and the post-merge repair share
with its denominator and coverage. Every share names its denominator, and an
empty denominator is `n/a`, never `0%`.

A park on growth alone is **future** until this result is read: this command
reports and changes no drive state or brake. Whether growth becomes a third
kind of the structural-churn brake is decided on the replay's result; until
then the growth signal stays advisory and the brake keeps its two kinds.

### Defect escape — did anything we declined come back?

**judgment** — Investigate candidate re-finds; mechanical proximity is evidence for adjudication, not an escape verdict.

The recall trade is only safe if declined findings mostly do not come back. That
is measured over `wont-fix` and `deferred` — the outcomes asserting "real, and
shipped anyway". `rejected` is excluded: it asserts the finding was wrong, so
there was never anything to escape.

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr defect-escape --since YYYY-MM-DD --until YYYY-MM-DD [--limit N] [--json]
```

**Pass `--until` whenever you are reproducing a recorded window.** A one-sided
`merged:>=` grows with the repository — the same open-ended query for a past
week returns more PRs a day later — and past `--limit` it evicts the
original PRs from their own baseline, since `gh pr list` returns the newest
matches.

It collects every declined finding in the window and attaches the signals worth
a second look — an `accepted` thread within 20 lines of the same anchor **and
raised after the decline was settled** (counted), one proximate but raised
earlier (reported, **not** counted: merge order does not establish finding
order, so a long-running PR's earlier finding is not this decline coming back),
one merely on the same file (reported, **not** counted: plain same-file matching
calls a large fraction of declines re-found, almost all coincidence on a hot
file), an issue-tracker follow-up key named in the decline's own reason, and later `fix`
commits touching the file. A decline whose own PR later accepted a proximate
finding is flagged as possibly superseded — also **reported, never excluded**,
because that heuristic is mostly coincidence too.

The anchoring, proximity and ordering rules are `harness:skills/drive-pr/lib/escape.ts`, which
owns them; note that anchoring falls back to `originalLine`, because a thread
loses its `line` exactly when someone acts on it. The mechanical signals do
count **candidate** re-finds — that is what the `re-found` headline reports —
but **no signal excludes a decline or settles an escape by itself**. The
adjudicated verdict is the human's, and the measured figures live in the
repository's recorded review-loop baseline rather than being restated here.

**The verdict per finding stays yours.** Automating "did this become a bug"
would produce a number with the authority of a measurement and the content of a
guess, on the one question the whole recall trade rests on. Record verdicts in
the repository's baseline document (the one the `defect-escape anchor` line
names; `harness:skills/drive-pr/lib/escape-baseline.ts` says where it is read from).

### The whole program — is the delivery process bending the curves?

**judgment** — Interpret the scoreboard against its recorded baseline and disclose incomplete measurements.

Everything above reads one PR, or a window of declined findings. The scoreboard
for the delivery process as a whole, its [fractal metrics](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), (review rounds, follow-ups, escapes across
many PRs) is one command over a window of merged PRs plus the issue tracker's
ledger:

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr fractal-metrics [--pr-days N] [--days N] [--until YYYY-MM-DD] [--json] [--out FILE]
```

It prints a verdict per metric (improved / flat / worse) against the recorded
baseline, or says why there is none — `context` (no "better" direction),
`no-baseline` (no comparison point until a human adopts its first measurement
into `fractal-baseline.ts`), `not-measured` (the value or a valid comparison
could not be established: a half that failed, low blame coverage, or a
non-default `--days`). The metric catalogue, directions and tolerances are
`harness:skills/drive-pr/lib/fractal-baseline.ts`; the ladder's round bands come from
`.config/review-triage.yaml`, so retuning the ladder retunes the cut. Exit `3`
means the scoreboard is **partial** and is still printed. Who runs it, when,
and where the result is recorded is the repository's decision; this section
deliberately does not set it.

The same PR window includes `merge_conflict_share`: the share of observed
merged PRs that met a conflict. It reads the sibling conflict-history report
and this clone’s live events. A PR is observed clean only when its own merge
ancestry is fully replayed and the forge reports no force-push. The replay
covers merges committed since the cohort's earliest sampled commit, PR opening
or merge, and a PR whose ancestry holds an older merge stays unknown; in a
partial clone with git before 2.45, which could fetch, every
PR's ancestry is unknown. Unknown PRs
stay in the cohort: the report prints coverage and whole-cohort bounds, and
withholds a verdict below `merge_conflicts.coverage_floor` in the fleet-health
file (default `0.9`), or when those bounds reach different verdicts. Record its
baseline as `baselines.merge_conflict_share.value` in that file. A capped forge
list withholds the verdict. Missing heads and invisible resolutions in other
clones are coverage limits, never evidence that a PR was clean.

### Ceremony versus progress — is the loop still producing product?

**judgment** — Assess the sensor evidence under its signal lifecycle; use the exact sampler below.

The scoreboard above asks whether the process as a whole is bending the
curves. The fleet-health sensor asks a narrower, *per-epic* question
on a rolling window: are coordination acts (review rounds beyond the configured `free_rounds`,
`pr-followup` issues minted, process-domain issues opened, re-arms recorded in
the forge ledger) outgrowing product
progress (merged PRs touching a product change area, issues completed, epics
accepted)?

**exact** — Use this command/template; substitute only the documented inputs and explicitly supported options.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" -- skill drive-pr fleet-health [--days N] [--until YYYY-MM-DD] [--limit N] [--json] [--out FILE] [--post]
```

One command produces every signal — ceremony ratio per epic, follow-up
generation depth, review carousel, delivery-system share — and a dashboard
`fleet-health` panel, where a repository runs one, renders the same
`runFleetHealth()` under the snapshot contract's staleness rules. It
**extends** the scoreboard's PR sampler, round definition and window
arithmetic rather than sitting beside them. Every definition and threshold is
in the repository's fleet-health file (`fleet_health.config`, by default
`.config/fleet-health.yaml`); the signal lifecycle
(suspected → diagnosis comment on the epic → resolved or cleared, with a
cooldown) and what a diagnosis comment looks like are in the header of
`harness:skills/drive-pr/fleet-health.ts`.

The report also carries an **epic census** of the started epics beside
`stuck-epic`: `finished-but-open`, `tail-blocked` and `orphan-risk`
(thresholds and labels in the [configuration reference](../../../CONFIGURATION.md#the-fleet-health-file)).
The census is read-only even under `--post`; it points at epics for the
closure step, and closing one still requires an accepting verdict or a waiver.

Read-only unless `--post`: only `--post` comments on an epic, one comment per
(signal kind, epic) however many PRs raised on it. Exit `3` means the run did not complete cleanly (gaps in the report, or a `--post` that was refused or failed) — read the stderr line, not the code alone. Its
GraphQL sampling is the heaviest consumer of a budget every agent on the token
shares, so it refuses to start below a floor (and at or below the floor of the
shared REST core budget, which it also enforces per request while it reads:
every request the run causes — its own listings, the drive-ledger read's
comment pages and permission checks — is charged before it is sent, and a
charge whose request may still be on its way to GitHub when a probe answers
stays counted until a probe that provably includes it)
and stops sampling after a run of consecutive failures — see
`harness:skills/drive-pr/lib/fleet-health-budget.ts` for the floors and the header of
`fleet-health.ts`. What it
asks GitHub for a pull request (its reviews, comments, changed files and
body) it asks as conditional requests, each page revalidated with the ETag
an earlier run kept (`harness:skills/drive-pr/lib/fleet-health-reads.ts`), so a page that
did not change since costs no primary rate limit.
