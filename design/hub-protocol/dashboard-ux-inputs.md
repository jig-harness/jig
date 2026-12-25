# Stage 3b handoff: Relay dashboard inputs against the hosted hub protocol

**What problem this solves.** The approved
[Relay dashboard prototype](../prototypes/relay-dashboard/README.md) was
designed before the hosted hub protocol finalized its query, tracing,
many-to-many linking, epic-dependency and native pull-request statistic
contracts. Stage 3b reviews and updates the Relay dashboard design against the
Stage 2 protocol so every screen, filter, command palette search, merge gate
and health panel maps directly to a bounded, scope-enforced hub operation with
zero ad hoc client scraping or unverified local shortcuts.

See [README.md](README.md) for the transport, tracing and paging contract,
[catalog-identity-and-sources.md](catalog-identity-and-sources.md) for Boundary
3 viewer operations (`OP-VIEW-01`–`OP-VIEW-15`), and
[schemas/viewer.schema.json](schemas/viewer.schema.json) for the exact wire
shapes.

---

## 1. Command-palette (`Cmd-K`) instant lookup and search

Operators jump straight to an item, pull request or epic from any view without
paging through tables.

- **Backed operation:** `OP-VIEW-04` (`work.list`) using `filter.query`
  (1–128 characters) and exact typed shortcuts `filter.issueKeys[]`,
  `filter.pullRefs[]` (`{ repoId?, prNumber }`), `filter.epicIds[]` and
  `filter.titleContains`.
- **Supported lookups:**
  - Number, alone or with its repository (for example, `42`, `#42`, `app#42` or
    `acme/app#42` → `filter.query`). It finds the pull request or the issue of
    that number, because a forge counts both together and a person need not say
    which it is. `filter.pullRefs` names a pull request only.
  - Tracker issue key (for example, `ENG-42` → `filter.issueKeys`).
  - Epic identifier (for example, `EPIC-12` → `filter.epicIds`).
  - Case-insensitive substring or token match across issue and pull request
    titles (`filter.titleContains` / `filter.query`); arbitrary user query trees
    and regular expressions are forbidden on the wire.
- **Scope guarantee:** Every lookup evaluates strictly inside the viewer's
  authenticated `(grantRevision, scopeDigest)` boundary before joins, counts or
  sorting—unauthorized repositories and issues never leak through totals or
  existence hints.
- **Correlation:** The dashboard sends a `W3C` `traceparent` header on every
  lookup and surfaces `meta.traceId` in error toasts so support traces jump
  directly to the matching hub request.

---

## 2. Epic Progress view

Teams need one prioritized view showing how an epic moves from backlog to
merged delivery without switching between the tracker and the forge.

- **Data inputs on every row (`viewerRowUpdate`):**
  - **Hierarchy and dependencies:** Tri-state `epicId` and `parentIssueId`
    (`null` confirms a standalone item; omitted means unknown) and tri-state
    `blockedBy[]` (`{ trackerInstanceId, namespace, issueId, issueKey }`; `[]`
    confirms unblocked; omitted means unknown).
    A GitHub parent in another repository uses `parentIssueRef`, with the same
    identity fields. The Hub includes it only when the viewer requests
    `X-Jig-Work-Parent-Ref: 1` and can read both repositories.
  - **Full lifecycle coverage:** Normalized `workflowState` (`done`,
    `in-progress`, `queued`, `blocked`, `backlogged`, `cancelled`) paired with
    `closedAtMs` and `filter.includeRecentlyDone: true` so recently completed
    epic children stay visible during the configured recent-done retention
    window (default 14 days).
  - **Many-to-many issue and pull request badges:** `linkedIssues[]` and
    `linkedPulls[]` (each tagged with `linkSource`: `tracker`, `pr-body`,
    `dispatcher` or `manual`) handle one issue backed by several pull requests
    and one pull request settling several issues without dropping links.
  - **Authoritative execution state:** First-class `driveState` (`driving`,
    `parked`, `stale`, `converged`, `ready`, `checking`, `stopped`, `held`),
    `blockerKinds[]` (`human-decision`, `conflict`, `ci-failing`, `stopped`,
    `hold`, `review-needed`, `dependency-blocked`) and `mergeReadiness`
    (`ready`, `checking`, `blocked`) sourced directly from the hub's work
    partition rather than scraped from pull request labels. A pickup held by
    a paused weighted priority lane (`core`, `tactical`, `peripheral` or
    `bug-other`) carries `pausedLane` and says so in `reason`; the Queue
    shows it as held apart from work that can start. The Hub includes
    `pausedLane` only when the viewer sends `X-Jig-Paused-Lane: 1`.
- **One-click dispatch authority boundary:**
  - **At cutover:** One-click dispatch executes the existing direct personal
    tracker write (`OP-VIEW-14`, `ADR-0019` / `ADR-0023`), assigning or
    starting the item under the user's own tracker credential. The UI must warn
    or disable dispatch when `blockedBy[]` contains open dependencies.
  - **Post-cutover optional hub-mediated dispatch:** If `work.dispatch` is
    enabled later, it follows the exact authority model of `work.retry`
    (`work.operate` capability—never granted to read-only team managers—plus
    exact `Origin` and `X-Jig-Csrf`, `idempotencyKey` and
    `expectedEvidenceRevision`, returning `request.recorded`) while still
    honoring hub policy, open `blockedBy[]` checks, active stops and
    `effect.consume`.

---

## 3. Rich faceting, sorting and keyset paging

Use `OP-VIEW-04` (`work.list`) for filters and sorting on Work, Merge and
Epic Progress. `OP-VIEW-02` (`viewer.snapshot`) shares the page shape and
accepts only `views`, `repoFilter`, `limit` and `pageCursor`. Invalidate and
requery affected filtered pages after an atomic feed update. Apply the
[personal action evidence rules](catalog-identity-and-sources.md#evidence-for-personal-actions)
to every projection.

| Control group | Wire fields (`workListFilter` / request) | Interface rule |
| --- | --- | --- |
| Scope & identity | `repoIds[]`, `hostIds[]`, `unclaimedOnly`, `issueKeys[]`, `pullRefs[]`, `epicIds[]` | Plural arrays match any listed value (logical `IN`); distinct fields combine (logical `AND`). |
| People | `assignees[]`, `unassigned`, `authors[]`, `requestedReviewers[]` | Distinguish confirmed unassigned (`assignee: null`) from unknown (`assignee` omitted). |
| Distinct source labels | `issueLabels: { any?, all?, none? }`, `pullLabels: { any?, all?, none? }` | Keep tracker labels and forge labels visually distinct and preserve exact source spelling; cap each clause at 20 labels. |
| Status & blockers | `workflowStates[]`, `driveStates[]`, `blockerKinds[]`, `mergeReadiness[]`, `isDraft`, `includeRecentlyDone` | Drive state and blocker chips come directly from hub state; never infer `held` or `stopped` solely from pull request labels. |
| Search & time ranges | `titleContains`, `query`, `updatedAfterMs`, `updatedBeforeMs`, `closedAfterMs` | Bounded plain-text matching (`1..128` characters); uniform `*AfterMs` / `*BeforeMs` range pickers. |
| Sorting & paging | `sort[]` (max 4 `{ field, direction }`), `limit` (`1..200`, default `50`), `pageCursor` | Keyset paging only (`offset` is rejected). Show next/previous page controls backed by `page.nextCursor`, `page.hasMore` and nullable `page.totalEstimate`; changing a filter or sort resets `pageCursor` cleanly, and a `grant-changed` or `cursor-invalid` error reloads from page 1. |

---

## 4. Native pull request status and diff indicators

Each row and linked pull request pill (`linkedPulls[]`) surfaces native forge
facts captured in `OP-SRC-06` (`forge.observed`) and projected by the hub so
reviewers can triage merge queues at a glance:

- **Merge and check state:** `mergeableState` (`clean`, `dirty`, `blocked`,
  `behind`, `unknown`), `ciStatus` (`queued`, `running`, `passed`, `failed`,
  `cancelled`, `unknown`) and `isDraft`.
- **Review conversation density:** `commentCount`, `unresolvedThreadCount` and
  `requestedReviewers[]` paired with deep links (`url`) to the forge pull
  request and `OP-VIEW-08` (`thread.get`) for inline inspection.
- **Diff size:** `additions`, `deletions` and `changedFiles` displayed as
  compact diff badges (`+142 / -38 · 6 files`).
- **Source attribution:** `author`, exact `pullLabels[]` and `linkSource`
  badges clarifying how each pull request connects to its tracker issue(s).

### Approvals on Work and Merge

Show the [approval summary](catalog-identity-and-sources.md#reading-pull-request-approvals)
on both views even with zero dispatchers. A pull can read “Forge approved”
and “Jig needs a human review of this commit” together. Show why. When
checks are running, show both waits. Say “Only approval remains” only for
`only-blocker`. Never infer approval from the requested reviewers.

Open `work.show` for a read-only timeline of requests, decisions, dismissals,
supersessions and reapprovals. Show who acted, when, the commit reviewed
and any gaps. Mark earlier commits as history. Link to the forge for review.
Keep [readiness](../../docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md)
and [delegated merge](../../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
unchanged. Phones offer neither approval nor a merge sent from the browser.

Replace Work, Merge and linked summaries in one complete batch, including
same-head dismissals and changes in requirements. Discard older detail
responses. Clear current conclusions on head, base, policy or visibility
changes pending fresh evidence. When the viewer disconnects or approval
evidence expires, show the observation time and mark the decision stale.
Use server time plus monotonic elapsed time and the approval's own expiry,
independently of readiness. Purge on grant loss.

---

## 5. Cutover parity gaps versus the Relay prototype

Stage 3b must close the following cutover parity gaps against the initial
[Relay dashboard prototype](../prototypes/relay-dashboard/README.md):

1. **Source-first rows with zero dispatchers online:** Work and Epic views must
   render open issues and pull requests directly from hub source partitions
   (`hostId: null`) even when zero dispatchers are connected; never hide work
   behind an online-host filter.
2. **`Checking` state and 10-minute offline readiness expiry:** Whenever a base
   branch moves or a check invalidates readiness, the hub sets `checking: true`,
   `mergeReadiness: "checking"` and `mergeCommand: null`. Clients must compute
   the 10-minute offline readiness expiry against `meta.serverTimeMs` (or
   `payload.serverTimeMs`) plus local monotonic elapsed time—never raw browser
   wall-clock time—and disable merge actions once expired or offline.
3. **Atomic Work and Merge updates on base-move conflict:** Split viewer batches
   (`batchId`, `batchPart`, `batchTotal`, with `cursor: null` until the final
   part) must apply atomically to both Work and Merge panels so a PR never
   appears `ready-to-merge` on Merge while `checking` or conflicted on Work.
4. **Direct browser Inbox Send and WebAuthn passkey encryption:** Answering
   human decision items in Inbox (`OP-VIEW-14`, `ADR-0019` / `ADR-0023`) writes
   directly from the browser under the user's own credential (encrypted locally
   via WebAuthn pseudo-random-function (`PRF`) key derivation where supported)
   and never passes personal forge or tracker tokens through the hub.
5. **No merge sent by a phone's browser:** A phone suppresses the merge command
   and delegated merge trigger (`OP-EFF-05`). It offers triage, Inbox replies,
   holds and stops and, once built, asking for the merge the Hub carries out
   ([merge-from-dashboard.md](../merge-from-dashboard.md)).
6. **Health view capacity, aggregate tokens and circuit-breaker holds:**
   At cutover, Health surfaces host-level aggregate `metrics24h.tokenSummary`
   (distinguishing explicit `0` from omitted unreported cache fields), active
   `accountWalls[]`, degraded sources (`health.degradedSources[]`), active
   [hub holds](../hub-resilience.md) (`health.hubCircuitBreakers.holds`)
   with age and next probe, current probe expiry or operator action,
   separate host `circuitBreakerStates[]`, and escalated effects
   (`health.escalatedEffects`). The share of input read from the prompt cache,
   and how often it was lost, come by model from an additive read outside the
   frozen contract (`health.caching`,
   [cache-use.ts](../../packages/protocol/src/cache-use.ts)), and tokens per
   stage of a delivered change from another (`health.deliveries`). Both are
   fed by the `usage` persisted on every `OP-HOST-07` (`work.result`). Charts
   of them over time are **post-cutover** (`OP-EXT-14` `analytics.export` /
   Health v2).

---

## 6. Post-cutover organizational interface inputs

Stage 3b should reserve clean layout slots and permission guards for three
post-cutover extensions without building their management flows at cutover:

- **Read-only hierarchical team views (`OP-EXT-15`):** Managers viewing a team
  subtree receive `work.read` / `health.read` without `work.operate` and
  without raw workstation paths (`machine` paths scrubbed). Action buttons
  (`retry`, `hold`, `release`, `stop`, dispatch) must gate strictly on
  `capabilities.includes("work.operate")` and hide or explain read-only scope.
- **Pinned organizational scaffolding and connector visibility (`OP-EXT-16`):**
  Attempt detail drawers (`work.show` / `receipt.get`) should reserve a compact
  provenance section displaying `appliedContextBundles[]` (`bundleId`,
  `repoId`, pinned `commitSha`) and `approvedConnectorIds[]` so engineers can
  see which shared rules, skills and read-only host-brokered connectors ran on
  each attempt.
- **Human-reviewed learnings proposals (`OP-EXT-17`):** Reserve an Inbox /
  Health category for hub-aggregated improvement proposals derived from
  advisory `learningSignals[]`, review dispositions and per-model token/cache
  economics—always rendered as reviewable links to tracker issues or draft pull
  requests, never as auto-applied live configuration changes.

---

## 7. Host filtering, shared multi-contributor hosts and fleet health cards

Stage 3b should design host filters and Health fleet cards around the four-tier
`fleetScope` (`none`, `owned`, reserved `team-scoped`, `all`) and shared
multi-contributor host model:

- **Privacy-preserving host filter on Work (`OP-VIEW-04`):** Support filtering
  by `filter.hostIds[]` (up to 20 hosts) and `filter.unclaimedOnly: true`. The
  hub intersects `hostIds[]` with the viewer's `fleetScope` before matching so
  an unauthorized or unknown host ID returns an empty list without ever leaking
  whether a peer workstation exists or owns a run.
- **Shared multi-contributor hosts (`hostKind: "shared"`, `ownerPrincipalId: null`):**
  Render shared pool hosts distinctly from personal machines (`hostKind: "personal"`).
  On shared hosts serving multiple repositories, display host-wide posture
  (`status`, `totalSlots`, `accountWalls[]`, `circuitBreakerStates[]`) alongside
  grant-filtered workload counts (`OP-VIEW-15` `host.capacity`) and only the
  active runs inside the viewer's authorized repository/team grant—never
  leaking unauthorized workload counts by subtraction or assuming every slot on
  a shared host belongs to one visible repository.
- **Fleet health cards (`hostCapacityEntry`):** Each host card in Health
  (`viewer.snapshot` `health.hosts[]` or paged `host.capacity`) surfaces:
  - **Liveness and posture:** `displayName`, `hostKind`, `ownership` (`mine`,
    `team`, `fleet`, `peer`—never exposing `ownerPrincipalId` for `peer`),
    `status` (`online`, `degraded`, `draining`, `offline`, `quarantined`,
    `revoked`), `lastSeenAtMs`, `incarnation`, `packageSetStatus`
    (`compatible` / `mismatch`), and `ownerLeaseRepos[]`.
  - **Live capacity and throttles:** `usedSlots` / `totalSlots`,
    `availableSlots`, `activeAttemptCount`, `accountWalls[]`,
    `circuitBreakerStates[]`, and `unresolvedEffectCount` (highlighting any
    stuck exclusivity lock awaiting reconciliation or escalation).
  - **Rolling 24-hour operational metrics (`metrics24h`, optional/nullable for
    newly enrolled hosts):** `completedAttempts`, `failedAttempts`,
    `abortedAttempts`, `medianAttemptDurationMs`, `slotUtilizationPct`, and
    optional `tokenSummary` (`inputTokens`, `outputTokens`, `cacheReadTokens?`,
    `cacheWriteTokens?`).
- **Fleet Admin: central host config and host reassignment (`fleet.admin`,
  `OP-EXT-18`, `OP-EXT-19`):**
  - Gate all fleet-administration controls strictly on
    `capabilities.includes("fleet.admin")` (never visible or callable under
    `work.operate` or read-only team manager grants).
  - Reserve a host-config drawer for whole-YAML operational overlay edits
    (`host-managed-config.yaml`) supporting side-by-side YAML diff preview,
    pre-save dry-run validation highlighting forbidden host-sovereign keys,
    one-click rollback to any previous `configRevision`, an immutable audit
    trail (`actorPrincipalId`, `beforeDigest`, `afterDigest`, `appliedAtMs`),
    and live host apply feedback (`appliedConfigRevision`,
    `rejectedConfigRevision`, `configStatus`, `configErrorCode` from
    `host.status`).
  - Reserve an ownership and team reassignment action allowing fleet
    administrators to move a host between `personal` and `shared` or reassign
    `ownerPrincipalId`, `teamIds[]` and `poolId` when team members move—with
    zero host re-enrollment and immediate audit trail recording.
