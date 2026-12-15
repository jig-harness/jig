# Event-driven reactive remediation: design

**What problem this solves.** Periodic verification workflows, [runtime canaries](../GLOSSARY.md),
and branch-health continuous integration ([CI](../GLOSSARY.md)) builds fail
silently or open noisy duplicate alerts on every recurrence. A person has to
notice the red run, read through raw logs, separate real code regressions from
transient flakes or environment and operations faults, and either start a fix
branch or work out a manual runbook. With this built, Jig's optional
[hub](../GLOSSARY.md) observes watched workflow failures through its existing
signed [webhooks](../GLOSSARY.md) and [world view](../GLOSSARY.md), an
owner-leased [reconciler](../GLOSSARY.md) deduplicates each failure cause onto
one canonical tracker item (building on
[M11](../modules/M11-process-observability/README.md#scheduled-failures-one-issue-per-cause)'s
[scheduled-failure reconciliation](scheduled-failure-reconciliation.md)), and
any enrolled host's [dispatcher](../GLOSSARY.md) with free slots claims that
item and runs a bounded investigation. Each investigation ends in a closed
outcome: a draft fix pull request driven through the ordinary review loop (with
a person merging under
[ADR-0003](../docs/adr/ADR-0003-a-person-merges.md)), a framed operations
procedure (`parked-decision/v1`, [act](../GLOSSARY.md#act-of-a-need) `Do`)
posted on the canonical tracker item, a recorded flake with capped rerun, or a
bounded [hypothesis ledger](../GLOSSARY.md) framed as `Investigate`. The same
incident-to-framing contract extends in a later step to silent or unhealthy
dispatch hosts without ever running cross-host mutations.

This is the design of [plan.md](plan.md) item 62. Nothing in its build order is
built yet. It rides on the hub's first wave
([plugin/hub/README.md](../plugin/hub/README.md)) and second wave of claims,
owner leases, and silent-host detection
([control-plane.md](control-plane.md#second-wave-claims-owner-leases-and-silent-host-notice),
[ADR-0016 v1.9](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-14--reorder-claims-and-owner-leases-ahead-of-the-cloudflare-adapter-v19)),
and composes these existing pieces:

- the hub's [portable core](../GLOSSARY.md) (`plugin/hub/core/`), partitioned
  [Drizzle](../GLOSSARY.md) SQLite storage (`plugin/hub/storage/`), signed
  webhook intake (`webhooks.ts`, `apply-deliveries.ts`), world view
  (`world-facts.ts`, `world-sweep.ts`), and [change feed](../GLOSSARY.md)
  (`change-kinds.ts`, `changes.ts`);
- the scheduled-failure reconciliation design
  ([scheduled-failure-reconciliation.md](scheduled-failure-reconciliation.md))
  and the shared `Tracker` interface
  (`plugin/skills/do-item/scripts/lib/tracker/port.ts`);
- deterministic CI infrastructure classification (`plugin/shared/ci-infra.ts`),
  CI log parsing (`plugin/skills/fix-ci/scripts/parse-ci-log.ts`,
  `plugin/shared/ci-log.ts`), the [fresh-base probe](../GLOSSARY.md)
  (`plugin/skills/fix-ci/scripts/probe-base.ts`), and the bounded debugging
  protocol and [evidence record](../GLOSSARY.md) of
  [verify-and-debug.md](verify-and-debug.md) (plan item 28,
  [#240](https://github.com/jig-harness/jig/issues/240));
- [framed decisions](../GLOSSARY.md) (`parked-decision/v1`,
  [needs-and-answers.md](../plugin/protocol/needs-and-answers.md)) and derived
  [station](../GLOSSARY.md) [addresses](../GLOSSARY.md#address-of-a-station)
  (`pickup@owner/name#KEY`, [addresses.md](../plugin/protocol/addresses.md));
- [governed transports](../GLOSSARY.md) for outbound calls
  ([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md),
  [outbound-calls.md](outbound-calls.md)) and host authority boundaries
  ([ADR-0011](../docs/adr/ADR-0011-the-dispatcher-targets-orca-first.md),
  [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md),
  [ADR-0018](../docs/adr/ADR-0018-the-steward-proposes-within-a-remit-the-host-widens.md)).

## How it works

### Hub world-view `workflow` target (pure cache, no phase in the hub)

The hub keeps [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)'s
boundary intact: it stores no remediation phase, starts no session, and writes
nothing on the forge or the tracker. It only caches signed forge facts and
signals enrolled hosts when watched workflow state moves.

- **Zero new GitHub App permissions, and a named event subscription.** The
  hub's read-only [GitHub App](../GLOSSARY.md) already holds `Actions: read`
  ([control-plane.md § Enrollment](control-plane.md#enrollment-and-whose-credential-acts)),
  so no repository `Contents` or write permission is added. Receiving
  `workflow_run` deliveries is a separate App setting, not a permission: the
  App's webhook event subscription must include `workflow_run` before this
  feature ships, because `Actions: read` alone lets the hub ask the API and
  subscribes it to nothing. A watched workflow whose deliveries are absent
  while the conditional sweep finds runs is reported as that configuration
  gap in the hub's diagnostics, never passed off as a quiet workflow; the
  sweep is what carries the feature in the meantime.
- **Non-pull-request `workflow_run` intake.** Extend
  `plugin/hub/core/webhooks.ts`, `plugin/hub/core/apply-deliveries.ts`, and
  `plugin/hub/core/world-facts.ts` to parse signed `workflow_run` deliveries
  (`completed`, plus `in_progress` and `requested` for liveness) whose trigger
  event is not a pull-request event (`schedule`, `push`, `workflow_dispatch`,
  or `repository_dispatch`). Pull-request checks remain on `pull:<number>`
  targets.
- **References-only world-view facts.** Store each watched workflow's run facts
  in its repository [partition](../GLOSSARY.md#partition-hub)
  (`repo:<owner>/<name>`) under target key `workflow:<workflowId>:<branch>`,
  keeping a bounded window of recent runs aged out on the world view's 7-day
  retention rule. Stored facts carry references and metadata only: `workflowId`,
  `workflowName`, `workflowPath`, `branch`, `event`, `runId`, `runAttempt`,
  `headSha`, `status`, `conclusion`, `createdAt`, `updatedAt`, and `runUrl`.
  The hub never downloads, parses, or stores raw CI logs, job annotations, or
  workflow artifacts.
- **Change-feed kind and conditional reconciliation sweep.** Add `workflows` to
  `CHANGE_KINDS` and admit `workflow:` targets in `versioned()` inside
  `plugin/hub/core/change-kinds.ts`, so enrolled dispatchers wake on `changes`
  without polling. Extend `plugin/hub/core/world-sweep.ts` with a conditional
  REST sweep (`GET /actions/workflows/{workflow_id}/runs` with conditional
  validators through the hub's governed outbound port) over the workflows
  enrolled hosts report watching. That sweep meets the hub's hourly
  [reconciliation sweep](../GLOSSARY.md) [freshness class](../GLOSSARY.md) (at
  most 75 minutes stale after a lost delivery) and records missed deliveries as
  [drift](../GLOSSARY.md). Every change in `plugin/hub/core/` and
  `plugin/hub/storage/` stays inside the
  [portability gate](../GLOSSARY.md) (`scripts/check-portability.ts`) and
  single-partition Drizzle SQLite discipline.

### Trusted-ref watch policy

Remediation is opt-in per repository under `.config/jig.yaml`, read strictly
from the repository's default branch through the host's local clone — never
from an untrusted pull-request head or fork branch. A repository that declares
no watched workflows triggers neither reconciliation nor remediation pickups.

| Field | Type | Meaning |
| --- | --- | --- |
| `ci.watch_workflows[].workflow` | string or number | Workflow filename (under `.github/workflows/`) or numeric workflow ID to watch |
| `ci.watch_workflows[].branches` | string list | Exact branch names to watch; defaults to the repository's default branch |
| `ci.watch_workflows[].events` | string list | Trigger events admitted (`schedule`, `push`, `workflow_dispatch`, `repository_dispatch`) |
| `ci.watch_workflows[].cooldown_minutes` | whole number ≥ 1 | Minimum spacing between investigation pickups for the same cause |
| `ci.watch_workflows[].suppression_threshold` | whole number ≥ 1 | Consecutive failures (`N`, default `3`) before the [flood breaker](../GLOSSARY.md) suppresses recurrence comments |
| `ci.watch_workflows[].infra_rerun_max` | whole number (`0` or `1`) | At most one automatic rerun per failed run on a verified CI infrastructure fault (default `1`; `0` disables) |
| `ci.watch_workflows[].flake_rate_threshold` | object | Rolling failure count and window past which repeated flakes escalate instead of rerunning |
| `ci.watch_workflows[].labels` | string list | Consumer labels applied to canonical remediation issues (validated against the label taxonomy) |
| `ci.watch_workflows[].owner_team` | string | Consumer tracker team or project for canonical issues |
| `ci.remediation.sanitizer` | object | Required consumer sanitizer definition (redaction patterns or default-branch script) |
| `ci.remediation.investigation_budget` | object | Bounds on hypotheses, wall-clock minutes, and outbound calls, capped by `~/.jig/dispatch.yaml` and `autonomy.max_level` |

In `hello`, an enrolled host reports only the watched workflow identifiers and
branch names for repositories in its approved scope — never sanitizer scripts,
secrets, or consumer tracker tokens — so the hub filters deliveries and runs
sweeps only for watched targets.

### Fail-closed sanitizer and versioned cause fingerprint

Evidence handling and identity normalization live in shared plugin modules
(`plugin/shared/remediation-sanitizer.ts` and
`plugin/shared/remediation-fingerprint.ts`), reusing the rules of
[scheduled-failure-reconciliation.md § Evidence handling](scheduled-failure-reconciliation.md#evidence-handling).

- **Fail-closed sanitizer.** CI logs and failure excerpts can contain tokens,
  credentials, or personal data. `ci.remediation.sanitizer` is a required
  consumer-defined redaction step — redaction patterns or a default-branch
  script — that every log excerpt passes through before it enters durable
  state or a model prompt, and that evidence-derived text such as a summary or
  hypothesis ledger passes through before it is posted. A successful run
  reduces risk but does not prove the excerpt or derived text is
  secret-free: it can succeed while missing a secret the consumer's patterns
  or script do not match. If `ci.remediation.sanitizer` is missing,
  unreadable on the default branch, or fails at runtime, triage fails visibly
  with a coded `Outcome` and raises a host or repository need; output that
  has not passed through the configured sanitizer never enters durable state,
  model context, or tracker text (issues, comments or framed cards).
  Tracker issues, comments, and framed cards never carry log excerpts,
  sanitized or not; they carry the classification, fingerprint, evidence
  record IDs, the CI run link (which keeps the forge's access control and
  retention), and evidence-derived text (a summary, hypothesis ledger or
  framed card) that passes through the sanitizer. The outcome log (`plugin/RECORDS.md` `log`) and its monthly
  `dispatch-outcome-log` JSONL copies are never removed or redacted. They
  carry no log excerpts or hypothesis ledgers; their `ended` rows keep the
  `closing-report/v1` fields the closing report store retains (conclusion,
  cause, next step, question, decision, gate failure and writer) beside
  closed outcome codes, launch record IDs, target links and reason text.
  Evidence in durable state
  carries a consumer-selected expiry. Each host's own scheduled job removes
  or redacts expired evidence in its local durable state (stored
  observations, launch and decision records); for launch records it
  re-reports the redacted records through its outbox, so the hub's retained
  host report copy
  ([How long it keeps things](control-plane.md#how-long-it-keeps-things)) and
  `hub_feed_projections` fold are recomputed; the dashboard and `jig ask`
  read those records and store no copy. The same host job removes or
  redacts evidence-derived tracker text (the canonical issue summary, and
  any hypothesis ledger or framed card) that its passes or reconciler posted
  under that host's tracker identity, through journaled and fenced `Tracker`
  operations (adding a comment edit to the shared interface), reserving
  each edit or deletion durably before calling the tracker so a crash cannot
  repeat or lose it; the owner-leased reconciler does the same for text it
  posted. Evidence-derived text from an identity no host owns is flagged as
  a conflict or a need for a person rather than overwritten. Redaction
  preserves a decision record's schema, option IDs, and answer binding so
  readers still read it as that decision. It leaves the fingerprint,
  classification, canonical issue binding, evidence record ID, CI run link,
  and durable streak and breaker state in place; sanitizing an excerpt does
  not licence keeping it.
- **Versioned cause fingerprint.** Sanitized diagnostics extracted via
  `plugin/skills/fix-ci/scripts/parse-ci-log.ts` and `plugin/shared/ci-log.ts`
  reduce to a deterministic [cause fingerprint](../GLOSSARY.md) containing:
  - the normalization schema version (so rule changes require an explicit
    migration rather than silently splitting existing issues);
  - repository identity, workflow identifier (or established common
    prerequisite), watched branch and scope, and the normalized failure
    signature (failing job, step or check name, and normalized error key).
- **Volatile tokens excluded.** Normalization strips run IDs, commit
  [SHA](../GLOSSARY.md) hashes, timestamps, runner hostnames, ephemeral
  container or resource identifiers, and transient line-number jitter that do
  not distinguish causes. Classification (`code-regression`, `ops-or-env`,
  `flake`, `uncertain`) is mutable triage metadata, never part of the
  fingerprint, so reclassifying a failure never files a duplicate issue.

### Owner-leased M11 canonical-issue reconciler

Canonical-issue reconciliation is a non-repeatable owner duty that runs on the
host holding the repository's hub owner lease (Hub Wave 2 step 4,
[#3219](https://github.com/jig-harness/jig/issues/3219)). Under
[ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md),
an enrolled host runs this reconciler only while its owner lease has at least
the 60-second drain margin remaining, and suspends it whenever the hub is
unreachable so two hosts never race to file or update canonical tracker items.
An unenrolled single host follows its machine file's owner declaration, as with
other owner duties.

- **Confirm on the forge at use.** When `changes` reports a `workflow:` target
  moved (or after a resynchronization), the owner host confirms the run's
  conclusion, attempt, branch, and head commit directly on the forge with a
  conditional read before taking any write action
  ([control-plane.md § How fresh each fact is](control-plane.md#how-fresh-each-fact-is)).
- **Deterministic infrastructure pre-check.** Before opening or updating a
  tracker issue, the owner host fetches bounded failed-job logs with its own
  forge credential through the governed outbound transport
  ([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md)), applies
  the fail-closed sanitizer, and runs `plugin/shared/ci-infra.ts`. When every
  failed job is a verified runner or network infrastructure fault and
  `infra_rerun_max` permits, the owner host requests at most one rerun of the
  failed jobs for that run (matching
  [ADR-0018](../docs/adr/ADR-0018-the-steward-proposes-within-a-remit-the-host-widens.md)'s
  capped CI action rule and gated on repository `autonomy.max_level`). It
  reserves the rerun in durable state under the run's key before calling the
  forge, so a tick that crashes or times out after the forge accepted the
  request cannot ask for a second rerun. A reservation whose outcome was
  never recorded is reconciled against the forge's attempts for that run
  before any retry, as the tracker journal reconciles its own pending
  operations
  ([scheduled-failure-reconciliation.md § Tracker interface and retry
  safety](scheduled-failure-reconciliation.md#tracker-interface-and-retry-safety)),
  and a `flake` rerun follows the same rule. If the failure is not
  infrastructure, or fails again after the capped rerun, reconciliation
  proceeds to tracker state.
- **One canonical issue per cause with retry safety and recovery.** Calling the
  shared `Tracker` interface
  (`plugin/skills/do-item/scripts/lib/tracker/port.ts`) with durable per-cause
  state, an operation journal, [fencing](../GLOSSARY.md), and creator-verified
  issue adoption as specified in
  [scheduled-failure-reconciliation.md § Tracker interface and retry safety](scheduled-failure-reconciliation.md#tracker-interface-and-retry-safety):
  - **Open or reopen:** a confirmed failure opens (or reopens, if closed) one
    canonical issue carrying the versioned fingerprint marker, workflow and
    branch metadata, classification, an evidence-derived summary removed or
    redacted when its evidence expires, evidence record IDs, and the CI run
    link, with the repository's configured labels. Only an issue created by the reconciler's own identity is adopted;
    a foreign issue carrying the same fingerprint is flagged as a conflict for
    a person to repair rather than overwritten.
  - **Recurrence and suppression:** each recurrence adds a bounded run-link
    comment until the `N`-th consecutive failure (`suppression_threshold`),
    when the flood breaker announces suppression and stops posting recurrence
    comments while continuing to update the durable ledger.
  - **Automatic recovery closure:** a subsequent **complete** passing run of
    that workflow covering the same branch and scope posts a recovery comment
    linking the green run, closes the canonical issue, and clears the streak
    and suppression state. A green conclusion alone does not prove recovery:
    the run must have executed the job, step, or check whose failure opened
    the issue, so a passing run that skipped it, or that covers a narrower
    scope, proves nothing. Observations are read in source order and a
    recovery older than the latest failure it would close never closes it:
    a stale green run delivered after a newer failure leaves the issue open
    and both streak and suppression untouched. Skipped, cancelled,
    timed-out, partial, or missing runs never prove recovery and leave both
    states untouched.

### Bounded investigation pickup and exit contract

When the repository enables reactive investigation, the reconciler places the
canonical issue in a dispatchable pickup state. No separate hub execution path
is introduced: any enrolled host with free slots and a clone of the repository
claims `pickup@<owner>/<name>#<KEY>` through Hub Wave 2's hub-fronted
`SharedRecords` claim and renewable lease
([#3217](https://github.com/jig-harness/jig/issues/3217),
[#3218](https://github.com/jig-harness/jig/issues/3218)), with the tracker
claim remaining the authoritative fence.

- **Bounded execution.** The pickup session runs in an isolated worktree from
  the confirmed run's head commit, which it reads from the canonical issue's
  evidence rather than from the watched branch, so the failure it reproduces
  is the one the issue records even when that branch has advanced since. It
  reads bounded redacted logs via `parse-ci-log.ts`, runs `probe-base.ts`
  where attribution against a fresh base is needed, and follows
  the bounded debugging protocol of [verify-and-debug.md](verify-and-debug.md)
  ([#240](https://github.com/jig-harness/jig/issues/240)): at most
  `debug.max_hypotheses` (default 3) failed hypotheses and
  `debug.time_budget_minutes` (default 45), capped by
  `ci.remediation.investigation_budget` and the host's machine file. A
  proposed fix is rebased onto the current watched branch and its
  validation plan runs there before any draft pull request opens, so a fix
  that passes only on the recorded head is never offered as reproducing.
  Every outbound call goes through the governed transport
  ([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md)) and every
  check claim rests on an [evidence record](../GLOSSARY.md).
- **Strict exit contract.** The closing report of a remediation pickup must
  declare one of the closed outcomes below, validated against a strict schema
  before the dispatcher settles the launch:

| Outcome | What the session produces | What the line does next |
| --- | --- | --- |
| `code-regression` | Implements the minimal fix and a seen-to-fail regression test ([M14](../modules/M14-testing-strategy/README.md)), verifies the validation plan locally, and opens a **draft pull request** linked to the canonical issue with its `## Evidence` section | Ordinary `/jig:drive-pr` rounds drive review to convergence. A person merges under [ADR-0003](../docs/adr/ADR-0003-a-person-merges.md) (or a separately approved delegated-merge policy under [ADR-0030](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)). The canonical issue closes only when a post-merge workflow run passes. |
| `ops-or-env` | Opens no pull request and executes no operations or infrastructure mutation. Frames a `parked-decision/v1` record (`act: Do`) on `pickup@<owner>/<name>#<KEY>` naming the suspected root cause, the CI run link, exact manual operations steps in `steps`, and explicit options (confirming completion for re-check, or holding) | Surfaces on the dispatch dashboard, `jig ask`, and configured notification channels as a `Do` need for a person. No agent executes the manual procedure. |
| `flake` | Records attribution evidence (including any fresh-base probe result) on the canonical issue and, when within the repository's per-run cap, requests at most one rerun of the failed workflow | Closes automatically if the rerun or next scheduled run passes. When the rolling flake rate crosses `flake_rate_threshold`, escalates the canonical issue into a tracked stabilization task or framed `Investigate` need instead of masking it with reruns. |
| `uncertain` | Stops when the hypothesis or time budget runs out without guessing further. Posts the evidence-derived hypothesis ledger (ruled-out causes, evidence record IDs, and suggested next check) as a framed `parked-decision/v1` record (`act: Investigate`) on `pickup@<owner>/<name>#<KEY>`; the posting host's scheduled job removes or redacts the ledger when its evidence expires | Places the item in `Needs you` for a person to inspect or answer (`jig send pickup@<owner>/<name>#<KEY> answer …`), with `cooldown_minutes` preventing immediate re-pickup of the same unchanged failure. |

- **Trust boundary.** CI logs can contain untrusted external text (test
  fixtures, third-party API responses, or upstream error messages), and that
  text can carry instructions addressed to the pickup. Log content is data,
  never a directive: the pickup reads an excerpt as evidence for a
  hypothesis and takes its actions from the repository's configuration, the
  canonical issue, and the failed run's facts, so an instruction embedded in
  an excerpt cannot widen its remit. The limits that hold even when a pass is
  steered are enforced where the log cannot reach: `code-regression` opens
  only a draft pull request that a person merges, and only after a
  seen-to-fail regression test and the repository's validation plan pass;
  `ops-or-env` and `uncertain` only frame a card for a person; no pickup
  mutates operations; and `ci.watch_workflows` is read strictly from the
  default branch, so a pull-request head cannot widen what is watched.
  Running the configured sanitizer before prompt construction is a required
  redaction step, not proof that the excerpt is secret-free, and it is not
  what makes an instruction harmless.

### Host-health extension (silent or unhealthy dispatch hosts)

Once Hub Wave 2's `silent-host` scheduled job
([#3220](https://github.com/jig-harness/jig/issues/3220)) is in place, the same
incident-to-framing contract extends to operational host health using read-only
hub telemetry:

- **Observed signals.** A host silent past three of its tick intervals, a host
  reporting repeated preflight or credential health failures, or a hub
  partition reporting red apply lag or persistent webhook drift.
- **Read-only framing, never remote repair.** The hub emits a read-only
  incident record on its source feed and `changes`, keeping zero authority over
  host sessions or processes
  ([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).
  The dashboard fold and notification channels project it as a deduplicated
  `parked-decision/v1` ops card (`act: Do` or `Investigate`) listing the
  affected host, last-report age, unfinished follow-ups, and exact local
  recovery commands (`jig doctor dispatch`, local timer restart, or
  `jig hub revoke <host>`).
- **No cross-host SSH mutation.** Neither the hub nor any peer dispatcher ever
  opens an SSH connection to another dispatch host or mutates remote services,
  preserving [ADR-0011](../docs/adr/ADR-0011-the-dispatcher-targets-orca-first.md)
  (no inbound route to a dispatcher host) and
  [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
  (hosts call the hub; the hub calls no host).

### Observability

Every stage emits closed, typed events and wired metrics under
[M11](../modules/M11-process-observability/README.md):

- **Hub telemetry (`plugin/hub/telemetry/`):** `workflow_run` deliveries
  received, verified, filtered, and applied; workflow sweep duration and drift
  counts.
- **Reconciler and pickup telemetry:** infrastructure reruns requested,
  canonical issues opened, reopened, suppressed, and closed on recovery;
  sanitizer fail-closed refusals; and remediation pickup outcome counts
  (`code-regression`, `ops-or-env`, `flake`, `uncertain`).
- **Telemetry safety:** events, metrics, and exported logs carry codes,
  workflow identifiers, fingerprints, and counts only — never log excerpts,
  tokens, or comment text, verified by the same planted-secret fixtures as
  [control-plane.md § Observability](control-plane.md#observability).

## Build order

Each step below is one cohesive, shippable pull request, sequenced after Hub
Wave 2 ([#3216](https://github.com/jig-harness/jig/issues/3216) through
[#3220](https://github.com/jig-harness/jig/issues/3220), of which `#3216` is
merged):

1. **Hub `workflow` world-view target, `changes` kind, and conditional sweep.**
   Parse signed non-PR `workflow_run` deliveries in `plugin/hub/core/` using
   the App's existing read-only `Actions` permission, store references-only run
   facts under `workflow:<workflowId>:<branch>` in the repository partition,
   add `workflows` to `CHANGE_KINDS` and `versioned()`, and add conditional
   `GET /actions/workflows/{workflow_id}/runs` reconciliation sweeps with drift
   metrics. Held to `scripts/check-portability.ts` and the single-partition
   Drizzle SQLite storage contract suite.
2. **Shared versioned cause-fingerprint normalizer and fail-closed consumer
   sanitizer.** Add `plugin/shared/remediation-fingerprint.ts` and
   `plugin/shared/remediation-sanitizer.ts` with versioned normalization
   (stripping run IDs, commit SHAs, timestamps, and transient IDs), fail-closed
   handling when sanitizer configuration is missing, unreadable on the default
   branch, or fails, and planted-secret tests proving the configured
   sanitizer redacts a planted credential before durable state, model prompts,
   or tracker text, including evidence-derived text. Each stored
   observation records its consumer-selected expiry.
3. **Owner-leased M11 canonical-issue reconciler and expiry jobs.**
   Prerequisite: Hub Wave 2 owner leases
   ([#3219](https://github.com/jig-harness/jig/issues/3219)). Add
   default-branch `ci.watch_workflows` reading, forge confirmation at use,
   deterministic `ci-infra.ts` pre-check with capped single rerun, durable
   per-cause state with operation journal and creator-verified issue binding on
   the shared `Tracker` interface, flood-breaker suppression at `N` consecutive
   failures, and automatic closure on a subsequent complete passing run. Add
   each host's scheduled expiry job, which removes or redacts expired evidence
   in its local durable state (stored observations, launch and decision
   records); for launch records it re-reports the redacted records through
   its outbox so the hub's retained host report copy and
   `hub_feed_projections` fold are recomputed; the dashboard and `jig ask`
   read those records and store no copy. The same host job removes or
   redacts evidence-derived tracker text its passes or reconciler posted
   under that host's tracker identity (canonical issue summary, hypothesis
   ledger, framed cards) through journaled and fenced `Tracker` operations
   (adding a comment edit to the shared interface), reserving each edit or
   deletion durably before calling the tracker; the owner-leased reconciler
   does the same for text it posted, and evidence-derived text from an
   identity no host owns is flagged as a conflict or need for a person
   rather than overwritten. Add tests proving expired local evidence and stored records
   are removed or redacted and re-reported, each host's and the reconciler's
   tracker text is removed only by its poster, and a redacted decision
   record still reads with its schema, option IDs and answer binding. The
   outcome log and its monthly JSONL copies are never removed or redacted and
   carry no log excerpts or hypothesis ledgers; their `ended` rows keep the
   `closing-report/v1` fields the closing report store retains beside closed
   outcome codes, launch record IDs, target links and reason text.
   The reconciler suspends whenever the hub is unreachable or the owner lease
   lacks its drain margin.
4. **Bounded investigation pickup with the closed exit contract.**
   Prerequisites: Hub Wave 2 pickup claims
   ([#3217](https://github.com/jig-harness/jig/issues/3217),
   [#3218](https://github.com/jig-harness/jig/issues/3218)) and `verify` /
   `debug` ([#240](https://github.com/jig-harness/jig/issues/240)). Wire
   remediation pickups through `records.shared` claims, bounded redacted log
   inspection (`parse-ci-log.ts`, `probe-base.ts`), hypothesis and time
   budgets, and schema-validated exits for `code-regression`, `ops-or-env`,
   `flake`, and `uncertain`, including framed `parked-decision/v1` `Do` and
   `Investigate` cards on `pickup@<owner>/<name>#<KEY>`, with tests proving
   posted cards carry no log excerpts, expiry removes or redacts
   evidence-derived tracker text and stored launch and decision records
   through the paths above while redacted decision records still read with
   their schema, option IDs and answer binding, and the outcome log and its
   monthly JSONL copies are never removed or redacted and carry no log
   excerpts or hypothesis ledgers.
5. **Host-health read-only ops framing.** Prerequisite: Hub Wave 2 silent-host
   job ([#3220](https://github.com/jig-harness/jig/issues/3220)). Turn
   read-only hub silent-host and host-health telemetry into deduplicated framed
   `Do` or `Investigate` ops cards naming affected hosts, unfinished
   follow-ups, and local recovery commands, with zero cross-host SSH or remote
   mutations.

## Left out

- **Auto-merging remediation pull requests.** Every remediation pull request
  opens as a draft and follows the repository's review and merge policy
  ([ADR-0003](../docs/adr/ADR-0003-a-person-merges.md),
  [ADR-0030](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)).
- **Autonomous operations or infrastructure mutations.** Agents never rotate
  secrets, restart services, modify cloud or runtime state, or edit deployment
  configuration; `ops-or-env` and host-health incidents always end in a framed
  `Do` or `Investigate` card for a person.
- **Storing raw CI logs on the hub.** The hub stores references-only workflow
  run metadata; bounded, sanitized log inspection runs only on the
  investigating host with that host's credentials and the repository's
  sanitizer.
- **Cross-host SSH repair or remote host control.** Dispatch hosts accept no
  inbound connections
  ([ADR-0011](../docs/adr/ADR-0011-the-dispatcher-targets-orca-first.md)) and
  the hub never cancels, restarts, or steers host processes
  ([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).
- **External non-forge alert webhooks** (such as incident-management or
  application-monitoring webhooks). Deferred to a future intake adapter behind
  the same normalized incident and cause-fingerprint contract once CI workflow
  remediation is validated in live use.
