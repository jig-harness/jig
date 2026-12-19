# Review capacity study

A line of agents can start work faster than the person who reviews it can
answer, approve and merge. Each new pickup then adds to a queue of work
waiting for that person, and work that waits long goes stale: a ready pull
request falls into conflict with its base, or its head moves past the one
its checks verified, and it has to be driven again. Holding new pickups
while the queue is full might help, or might only add delay. This tool
measures the queue from the [dispatcher](../../GLOSSARY.md)'s
[outcome log](../../GLOSSARY.md) and replays a candidate
[start limit](../../GLOSSARY.md#start-limit) over it, so that question is
answered from evidence before anyone turns a limit on.

It is **experimental and read-only**. It reads log files and writes
nothing, calls nothing outside the machine, and changes no dispatch
decision. It ships with no release and is no maturity requirement. Its
study protocol (decision owner, baseline, windows, and the criteria for
acting or withholding judgement) is the
[review capacity study design](../../design/review-capacity-study.md); the
practice it serves is
[M12's start limit at the slowest stage](../../modules/M12-parallel-agent-ergonomics/README.md#limiting-starts-at-the-slowest-stage-a-worked-example),
and it counts waits as
[M11](../../modules/M11-process-observability/README.md#counting-waits-without-dropping-open-work)
says.

## Usage

```sh
# An observation: a host's own log, its monthly text copies.
bun tools/review-capacity/study.ts \
  --log ~/.local/state/jig/dispatch/log-2026-11.jsonl ~/.local/state/jig/dispatch/log-2026-12.jsonl

# The same, against a baseline window of the same length, as JSON.
bun tools/review-capacity/study.ts --log <files…> \
  --from 2026-12-01T00:00Z --to 2026-12-15T00:00Z --baseline 2026-11-17T00:00Z --json

# A demonstration on synthetic rows: growing, burst or recovery.
bun tools/review-capacity/study.ts --scenario recovery
```

The dispatcher in the frozen release on `main` keeps the copies in
`~/.local/state/jig/dispatch/`; this checkout has no dispatcher to write
or print them. Give the log
from before the release that began logging needs (0.314.0) as well, or the
study cannot know which needs were already open when its rows begin, and
judges no pickup clear. Any usage error prints the full option list.

| Option | Default | What it sets |
| --- | --- | --- |
| `--log <file>…` | | The log's text copies (`log-<yyyy-mm>.jsonl`, or the output of `jig dispatch log --jsonl` run from `main`'s release) |
| `--scenario <name>` | | A demonstration instead of a log: `growing`, `burst`, `recovery` |
| `--forge <file>` | none | Forge facts, below |
| `--from`, `--to` | the fortnight up to the last row | The window |
| `--baseline <instant>` | none | The start of a baseline window as long as the window |
| `--repo <owner/name>` | every repository | The repositories studied; repeat it |
| `--pool` | one queue per repository | Judge every repository against one shared queue |
| `--scope review\|needs\|ready` | `review` | Count needs and ready pull requests, or one of the two |
| `--hold-depth`, `--hold-age`, `--resume-depth` | 4, 24 hours, 2 | The rule replayed |
| `--sweep-depths`, `--sweep-ages` | 2,4,8,16 and 0,24 | The sensitivity table's rules |
| `--release <from>/<to>` | none | A stretch in which a person released the hold (a held pickup starts when it begins); repeat it |
| `--gap <minutes>` | 60 | The longest silence between the tick's rows still counted as observed |
| `--reopen <minutes>` | 30 | A need that reopens within this is the same wait |
| `--coverage-floor <share>` | 0.9 | Below this share observed, the comparison is withheld |
| `--unseen-wait <hours>` | no limit | An assumed longest wait for a merge no row showed ready |
| `--json` | | Print the study as JSON |

It exits 0 with the report, and 2 for a usage error, a file it cannot read
or files that hold no row of the log.

### Forge facts

The log sees most merges only when their follow-up starts, and sees nothing
of a pull request closed unmerged or merged with no follow-up. A person can
give the forge's own record instead, one listing per repository (the tool
itself never calls the forge):

```sh
gh pr list --repo owner/name --state all --limit 1000 --json number,mergedAt,closedAt \
  | jq -c --arg repo owner/name '.[] | {repo: $repo, number, mergedAt, closedAt}' > forge.jsonl
```

A fact then times each merge or close exactly, a merge or close for a pull
request no row names counts as an unseen wait in the upper bound, and a pull
request the forge lists as open affirms that its ready wait is still waiting.
The report counts the facts it read and the fact lines that did not read.

## What it reports

- **Protocol** first: the question, decision owner, and the criteria for
  acting and for withholding judgement, kept with the figures.
- **Coverage** first: the share of the window the rows can speak for, each
  stretch they cannot (a silence longer than the gap, rows from before needs
  were logged, a failure notice), whether the rows reach back before need
  rows began, and the waits it can only bound.
- **Waiting on a person** (unknown, with no figure, where the rows observe
  none of the window): the queue's depth at the start, end and peak
  (observed, and its upper bound; the mean and peak over the stretches the
  rows observe only), the oldest outstanding wait, the waits
  already open at the start and still open at the end, time waiting inside
  the window, arrivals and clearances a day over the window and its last
  week, who or what cleared each wait, the same by cause,
  [lost readiness](../../GLOSSARY.md#lost-readiness) by cause, the
  operations needs it leaves out, the self-clearing work beside it, merged
  pull requests, and the delay to first actionable feedback.
- **Comparison** with the baseline window: the queue's mean depth, and wait
  and lost readiness per merged pull request, by cause, with no figure for
  a window the rows never observed; a conclusion is withheld below the
  coverage floor, when the rows do not reach back before need rows began, or
  when a window merged nothing.
- **Replay**: each new pickup's verdict (would start, would wait, unknown,
  released by a person), how long the held ones would have waited, and the
  starts the rule never judges that carried on while it held. The text
  lists the first ten pickups that would wait and the first ten a person
  released; `--json` lists every judged pickup.
- **Sensitivity**: the same replay under the other rules.
- **What this cannot claim**, last.

A demonstration says so in its first lines; only an observation says
anything about a line.

## Layout

| File | Role |
| --- | --- |
| `rows.ts` | Reads log copies (one row per key, unreadable lines counted) and forge facts |
| `coverage.ts` | The stretches the rows can speak for, and why the others cannot |
| `needs.ts`, `ready.ts` | Needs and ready pull requests as waits, with their bounds |
| `episodes.ts`, `intervals.ts`, `timeline.ts` | The wait shape, interval lists, and the queue's two bounds over time |
| `measures.ts`, `work.ts` | A queue's figures over a window; completed and self-clearing work, first feedback |
| `decisions.ts` | Starts read back from the log, new pickups apart from every kind the rule never holds |
| `rule.ts`, `replay.ts` | The candidate rule, and its replay over both bounds |
| `analyse.ts` | The study end to end, with the baseline comparison and the sensitivity table |
| `scenarios.ts` | The demonstrations |
| `report.ts`, `study.ts` | The text report and the command |

The tests sit beside the files (`bun test tools/review-capacity`), on
synthetic rows only (`test-rows.ts`).
