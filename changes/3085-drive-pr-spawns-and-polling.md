---
release: patch
---

Reduced per-round subprocess overhead and repeated Git and GitHub CLI polling in the `drive-pr` skill and shared GitHub transport.

### Changed

- `drive-pr` now executes internal `drive-state.ts` reads and mutations and sibling helper invocations (`drive-status.ts` round gates, `reconcile-replied-threads.ts`, `list-unresolved-threads.ts`, `summary-findings.ts`, `mark-ready.ts`, `loop-metrics.ts`, `resolve-thread.ts`, and `unresolve-thread.ts`) in-process instead of spawning nested Bun processes, preserving per-call deadlines, stream isolation, lease fencing, and forge rate-limit accounting. A state lock wait observes the in-process deadline, so a timed-out mutation stops instead of acquiring the lock and writing after its caller has moved on; a mutation already inside the lock abandons before its durable write once that deadline has passed.
- Shared conditional GitHub polling memoizes repository scope resolution per working directory against live Git config content and explicit `owner/repo` paths, and `WaitingEvaluationCache` and `FinalCiWait` pass explicit repository names so repeated status polls avoid redundant `git` subprocesses.
- Read-only `gh api` calls through Jig's governed GitHub runner now use a direct HTTP transport backed by a cached token from `gh auth token` (or environment credentials) when enabled, falling back cleanly to the `gh` CLI for mutations, unsupported flags, test doubles, or when `JIG_GITHUB_TRANSPORT=gh` is set. It classifies those ineligible calls before any origin read, so they reach the CLI without waiting on Git; it resolves `{owner}`/`{repo}` from the invocation's current Git context with an asynchronous read bounded by the call's deadline, gives the CLI fallback only the budget that remains, accepts the `JIG_GITHUB_API_URL` override only for a loopback test server, refuses redirects so one admitted call sends exactly one HTTP request, and bounds token acquisition and the request by one deadline; every request stays one governed request, so a 401 is reported rather than retried inside the first one's budget and ledger row.
