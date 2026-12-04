---
release: minor
---

### Added

- `jig dispatch capacity [--days N] [--ai-review-db PATH]... [--json]`
  reports how a dispatch host's accounts, stages and models spent tokens and
  agent-hours over a window, as the `capacity-snapshot/v1` report: per
  account its launches, agent-hours a day, the share of ticks at its safety
  ceiling, walled or weighted 0, its startup fault and the quota its program
  last recorded (for an OpenCode Go account, the usage windows the dispatcher
  last kept); per stage (`pickup`, `rearm`, `followup`, `steward`,
  `takeover`, `interactive`, and an external reviewer's `ai-review` by tier)
  its tokens split into uncached, cache-written, cache-read, output and
  reasoning, its cache hit and its models; the re-arms, follow-ups and
  reviews per pickup (a ratio of the window's totals); how many launches ran at once; and findings
  such as a frontier model on a follow-up or steward pass. A Codex
  subagent's tokens count toward the launch of the session it was started
  from. What it cannot read (a receipt, a launch record, a session file or
  directory) is left out and counted in the report; standard error names
  the first five with their cause. It is read-only
  and sends nothing off the machine; its collector is a function another
  program can import. See [the capacity skill](../plugin/skills/capacity/README.md).
- `/jig:capacity` writes an offline, theme-aware scenario simulator page
  from that report and a plan catalog that ships with each price and term's
  vendor page and the day it was read: it scales development throughput,
  serves each model tier from the plans that cover it, and shows the largest
  multiplier a mix sustains, the plans that run out above it, its monthly
  cost against a
  budget, seat limits, vendor terms, an account holding most of a tier, and
  the catalog's traps for a model on a plan. A machine's
  `~/.jig/capacity-plans.yaml` replaces or adds plans and names each
  account's plan ([the capacity plan catalog](../plugin/CONFIGURATION.md#the-capacity-plan-catalog)).
- An external AI reviewer can have its work counted by writing a
  [review-usage export](../plugin/skills/capacity/references/review-usage-schema.md),
  a SQLite file in the `jig-review-usage` schema Jig defines; Jig reads no
  reviewer's own database.
- The agent-harness interface gains an optional `telemetry` operation: the
  session files an account's program wrote in a window and each one's tokens
  by model and by what they bill as, with the quota reading it recorded.
  Claude Code and Codex supply it; OpenCode, which keeps its sessions in a
  database, reports its sessions as not supplied. A harness's existing
  `usage` operation is unchanged.
