---
release: minor
---

### Added

- Every dispatched pass now records what it used, on a subscription account
  as on a provider account: one row per launch in the dispatcher's state
  database (`pass_usage`), with its uncached, cache-written and cache-read
  input and its output, the share of them its subagents used, by role, where
  Claude Code files their transcripts apart, and its stage, account, harness,
  model, duration and how it ended. A subscription pass's row carries no
  cost and takes no spend reservation; usage that could not be read is kept
  as unavailable or partial, never as zero; a launch settled twice keeps one
  row and adds one request to the cost ledger. A provider pass's cost now
  also counts the requests of Claude Code subagents whose transcripts sit
  beside their session's, each request once; a pass more than one model ran
  is priced model by model, and its cost is unknown when one of them has no
  configured price or some of its
  tokens name no model in the transcript. **Consumer action:** none.
