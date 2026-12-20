# Relay after the hosted hub cutover

Someone opening Relay should see their issues and pull requests (PRs) even
with every [dispatcher](../../../GLOSSARY.md) stopped. They should be able
to see what changed, what is waiting and which actions are safe. The
[offline demo](README.md) establishes the layout and interaction patterns.
Keep it reproducible and keep the standalone dashboard usable without a hub.

This design review compares the demo source at `0f79e3977` (2026-12-17) with
the [dashboard inputs](../../hub-protocol/dashboard-ux-inputs.md),
[viewer operations](../../hub-protocol/catalog-identity-and-sources.md)
and [closed viewer schemas](../../hub-protocol/schemas/viewer.schema.json).
The checks below are acceptance scenarios for the hosted implementation.
They still need live feeds, keyboard and device testing.

## What changes on screen

| Demo source and behavior | Hosted design at cutover |
| --- | --- |
| [Shell](src/main.tsx) and [model](src/model.ts) use issue numbers for routes, selections and ordering. | Retain navigation, theme and phone layout. Address work by instance, repository and `workId`, Inbox cards by `inboxId`. Add a global search button and Cmd-K. Switching accounts clears protected state. |
| [Work](src/Work.tsx) searches local fixtures, shows review history and sorts by rounds or stall. | Lead with source state. Put execution beside it, with a separate host filter. Use server sorting and source counters. Add Epic Progress as a Work view with a dependency list on narrow screens. |
| [Merge](src/Merge.tsx) and [ranking](src/mergeData.ts) simulate move-first and shared-file impact. | Show Checking separately from ready work. Keep selection synchronized with Work. Hide simulations that need file overlap, risk weights, waits or ready-since times absent from the feed. A user's preferred order conveys no authority. |
| [Inbox](src/Inbox.tsx) simulates an answer and a station receipt by issue. | Separate outstanding questions from recent outcomes. Pin each choice to one [occurrence](../../../GLOSSARY.md#occurrence-identity). Distinguish submitting, sent, outcome unknown and verified action. |
| [Health](src/Health.tsx) uses [fixture history](src/healthData.ts), selectable date ranges and named machines. | Use visible fleet cards with reporting age, current posture and rolling 24-hour results. Suppress longer histories and per-model economics until corresponding reads exist. |

## Keep Work and Merge on the same revision

Use one [viewer feed](../../../GLOSSARY.md#viewer-feed) and one committed
state for views, counts, drawers and pending confirmations.

1. `OP-VIEW-01` (`viewer.hello`) establishes the instance, principal,
   capabilities, fleet scope, [grant revision](../../../GLOSSARY.md#grant-revision),
   `scopeDigest` and expiry. Send `traceparent` on hub calls. Show
   `meta.traceId` when supplied on errors. Keep credentials and request
   proofs out of diagnostics.
2. Stage every page of `OP-VIEW-02` (`viewer.snapshot`) for the same scope
   and snapshot. Its request accepts `views`, `repoFilter`, `limit` and
   `pageCursor`. Follow `page.nextCursor` for pages. Publish the entire
   result together and start `OP-VIEW-03` (`viewer.changes`) from **page
   one's feed cursor**. An update during paging must still arrive.
3. For a split revision, retain the previous committed cursor. Require
   consistent scope, `batchId` and `batchTotal`, and consecutive `streamSeq`
   and `batchPart` values. Ask for each next `partIndex` with that previous
   cursor and batch identifier. Intermediate parts carry `cursor: null`.
   Suspend actions during assembly. Only on the final non-null cursor
   apply row replacements, removals, Inbox and Health changes together,
   then save the cursor. Discard incomplete or inconsistent batches and
   resume from the last commit or reload the snapshot. Never resume from
   a cursor without its matching state.
4. Discard late replies after account, scope or query changes. On grant
   narrowing, invalidation or expiry immediately remove protected data,
   searches, pending parts and confirmations, then obtain fresh authority.
   Losing access settles no question. On reset or expired feed cursor
   reload the snapshot. Invalidate affected filtered pages on changes and
   refresh their membership via `work.list`. A stale page cannot put an
   older row or an expired command back in either panel.

Follow the [readiness rule](../../../docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md)
and [source freshness contract](../../hub-data.md). A PR can qualify without
a drive. Labels may prioritize a refresh. On a head or base change, clear
rank, preview, confirmation and command immediately across both panels.
Show **Checking** for `checking: true`, `mergeReadiness: "checking"` or
missing required evidence. Expect `mergeCommand: null` while checking.
A confirmed conflict removes the PR from Merge and marks Work in one commit.

Use `meta.serverTimeMs` or `payload.serverTimeMs` plus local monotonic
elapsed time. Account conservatively for transit delay. At the earliest
required evidence expiry (`readinessExpiresAtMs`, at most ten minutes from
the observation), remove rank and command even offline. A fresh poll cannot
renew old evidence. Disable writes on disconnect. If timing is uncertain
after sleep or reload, clear actions before painting and refresh. Never use
the browser wall clock to extend the grant or readiness.

## Find and understand work

**Source first.** Default to all authorized repositories. Render issues
without PRs, PRs without issues and rows with `hostId: null`. A missing
host field may mean hidden or unknown. Never infer unclaimed from omission.
Show degraded source coverage and distinguish no matching rows from an
incomplete read. Use every visible `linkedIssues[]` and `linkedPulls[]`
entry with its `linkSource`. Deduplicate by source identity when counting.
Preserve separate tracker and forge labels (nested summaries use `labels`).
Display `workflowState`, `driveState`, `blockerKinds[]` and
`mergeReadiness` independently.

On PR rows and linked pills, show `author`, `requestedReviewers[]`,
`isDraft`, `mergeableState`, `ciStatus`, `commentCount`,
`unresolvedThreadCount`, `additions`, `deletions` and `changedFiles` where
reported. Link to the authorized source when available. Totals cannot
reconstruct the demo's per-round chart. Open details with `OP-VIEW-05`
(`work.show`). Use its IDs on demand for `OP-VIEW-08` (`thread.get`, summary
and resolution) or `OP-VIEW-07` (`receipt.get`, requires `fleet.read` and
host visibility). A missing or inaccessible detail gives the same unavailable
state. Never fetch upstream data per row.

**Search and facets.** Use `OP-VIEW-04` (`work.list`) for Work, Merge,
Epic Progress and the palette. Give the search button the same behavior
as Cmd-K. Restore focus on dismissal. Cancel superseded lookups. The hub
applies scope before joins, matching, sorting and counts.

| Control | Request |
| --- | --- |
| Jump to PR, issue or epic | Number or qualified reference → `pullRefs[]` with optional `repoId` and required `prNumber`. Use `issueKeys[]` or `epicIds[]` for typed keys. Offer disambiguation across visible matches. |
| Text and scope | `query` or `titleContains`, 1–128 plain characters. Use `repoIds[]`, up to 20 `hostIds[]` or `unclaimedOnly`. An unknown or forbidden host produces the same empty result. |
| People | Map `assignee` to `assignees[]`, `author` to `authors[]`, and reviewers to `requestedReviewers[]`. `unassigned` matches confirmed null. Omitted means unknown. |
| Labels | Keep `issueLabels` and `pullLabels` separate with exact spelling and `any`, `all`, `none` clauses of up to 20 labels each. |
| Progress and dates | `workflowStates[]`, `driveStates[]`, `blockerKinds[]`, `mergeReadiness[]`, `isDraft`, `includeRecentlyDone`, `updatedAfterMs`, `updatedBeforeMs`, `closedAfterMs`. |

Combine alternatives within ordinary plural fields and require each active
field. Offer up to four sort terms from `priority`, `updatedAtMs`,
`closedAtMs`, `driveState`, `prNumber` and `workId`, with stable `workId`
tie-breaking. Request 1–200 rows, default 50. Use `page.hasMore` and opaque
`page.nextCursor`, keeping prior page starts for Back. Treat a null
`totalEstimate` as unknown. Reset to page one on query or sort changes
or `cursor-invalid`. On `grant-changed`, clear the old scope first.
Never send offsets or use a list cursor for the live feed.

**Epic Progress.** Query `epicIds[]` with `includeRecentlyDone: true`.
Label the recent window (default 14 days). Count distinct visible children by
`workflowState`, showing cancellations separately and `closedAtMs` when known.
Mark partial progress until all pages arrive. Group using `epicId` and
`parentIssueId` (null means no relationship, omitted means unknown).
Draw a directed acyclic graph from each prerequisite in `blockedBy[]` to
its dependent. Provide the same edges in a keyboard-accessible list. Match
on tracker instance, namespace and issue identity. Report a cycle or missing
evidence as unresolved. Never disclose hidden endpoints or treat unseen
children as finished.

Place **Dispatch** on the issue row. Enable for a human with an
authorized personal tracker credential and verified eligibility.
An empty blocker list confirms no dependencies. Disable for
open, unknown or unresolved blockers and active stops. One click opens
confirmation of the exact item and tracker assignment or start via
`factory`. The browser makes the direct personal write (`OP-VIEW-14`).
Show that the tracker accepted the write separately from a managed start.
No offline start or hub `work.dispatch` at cutover. A later hub-mediated
dispatch would require `work.operate`.

## Answer safely

Follow [browser Send](../../../docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md)
and [local unlock](../../../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md).
For `OP-VIEW-14` use the browser's own credential over a secure page or
loopback. Send through the approved provider module to the configured
secure origin only. Reject redirects. Never pass personal tokens to the hub.
Check the credential's fresh budget, recheck the target and confirm the
actor, destination and exact write. A changed target, framing, answer or
credential cancels confirmation. Read back an uncertain write before
offering another attempt.

For Inbox, require an explicit choice. Use the shared
[structured answer](../../../plugin/protocol/needs-and-answers.md)
builder, including the framing digest and required comment record.
Wait for verified evidence of the outcome. An accepted comment or a
disappearing card alone cannot establish that the station acted.

With [WebAuthn](../../../GLOSSARY.md) local unlock enabled, use the
pseudo-random function (PRF) extension to derive the encryption key.
Verify a create, read and decrypt round trip before storing ciphertext.
Keep unlocked credentials in memory for a fixed session (30 minutes by
default, four hours maximum). Drop on lock, expiry or close. Default on
for phone and off for desktop. Show **Unlock unavailable** on failure
without silently storing plaintext. Explain any explicit opt-out.

Phone supports triage, Inbox answers, holds and stops. Omit merge
commands, shortcuts and triggers, including on deep links or resize.
Require a phone credential without merge rights. Desktop personal merge
requires current evidence, a matching target, permission and separate
confirmation. Delegated merge (`OP-EFF-05`) belongs to the trusted
publisher. Never invoke it from Relay.

For hub requests, gate retry, hold, release and stop (`OP-VIEW-09`
through `OP-VIEW-12`) on `work.operate`, exact `Origin`, `X-Jig-Csrf`
and an `idempotencyKey` per intent. Retry, hold and release bind
`expectedEvidenceRevision`. Stop names the attempt, drive or stage
scope and reason. Only a human can lift a human stop. Follow
`request.recorded` with `OP-VIEW-13` (`request.show`) to show the outcome.

## Fleet Health and later extensions

Use authorized `health.hosts[]` and paged `OP-VIEW-15` (`host.capacity`,
`health.read` or `fleet.read`). Show `quarantineActive`, `degradedSources`
and `escalatedEffects` where authorized. Under `fleetScope: "none"`, show
no host picker. For `owned`, show personal machines and eligible shared
hosts. Reserve `team-scoped` for later. Only `all` gets fleet totals.

- Show name, `hostKind`, ownership, status, last report, incarnation,
  package compatibility, total slots, account walls and circuit-breaker
  holds. Shared hosts have `ownerPrincipalId: null`. Never show a peer's
  owner identifier.
- Label `usedSlots`, `availableSlots`, `activeAttemptCount`,
  `ownerLeaseRepos[]`, `unresolvedEffectCount` and metrics as scoped.
  Use returned values. Never subtract to estimate hidden work. Exclude
  offline capacity and label spend through the last report.
- Show `metrics24h` completed, failed and aborted attempts, median duration,
  slot utilization and `tokenSummary` input, output, cache reads and writes.
  Missing or null metrics mean unavailable. A missing cache count differs
  from zero. Never average host medians.

Reserve these [extension](../../hub-protocol/catalog-effects-and-extensions.md)
locations without enabling management flows at cutover.

| Location | Later contract |
| --- | --- |
| Health analytics | `OP-EXT-14` enables per-model, cache and stage reporting from day-one capture. |
| Team selector | `OP-EXT-15` scopes hierarchical team views. Read-only managers see no machine paths or operational controls. |
| Attempt drawer | `OP-EXT-16` needs a scoped read of `appliedContextBundles[]` with bundle, repository and pinned commit, plus `approvedConnectorIds[]`. Host reporting alone cannot populate a viewer drawer. |
| Inbox and Health | `OP-EXT-17` links advisory `learningSignals[]` proposals to issues or draft PRs for human review. Never auto-apply. |
| Host drawer | `OP-EXT-18` needs a whole-file configuration diff, dry run rejecting host-only keys, revision check, immutable audit, rollback as a newer revision and applied or rejected feedback. `OP-EXT-19` changes ownership, teams and pool without re-enrollment. Require `fleet.admin` on both display and submission, separately from fleet visibility and `work.operate`. |

## Evidence required before enabling actions

The [viewer contract](../../hub-protocol/catalog-identity-and-sources.md#evidence-for-personal-actions)
adds `issueRef`, `mergeTarget` and `decision` to cover these baseline gaps.
Test the producer and consumer together. Reject
incomplete evidence even when a summary is present.

| Baseline gap | Required behavior and acceptance check |
| --- | --- |
| The primary row has an `issueKey` but dependencies carry canonical identities. | Supply a scoped primary issue reference matching `blockedBy[]`. With duplicate keys in different namespaces, connect only the correct edge and dispatch only the verified item. |
| A `mergeCommand` string does not identify the compared commits safely. | Supply a typed PR target and exact head and base bound to the evidence revision. Never parse or execute display text. A base change during confirmation cancels it even when the head stays fixed. |
| Inbox summaries, optional occurrence and question digest, thread summaries and receipts cannot construct a verified answer. | Supply a bounded decision with receiver, target, occurrence, key, versioned framing and choices. Verify the retained answer digest independently of the hub question digest. Reframing the same issue invalidates the pick. |

Exercise the full path with all dispatchers offline. Load an unclaimed PR
and its linked issues. During snapshot paging advance the base. Deliver
Checking in a split batch, drop the last part and reconnect. Neither panel
may offer a merge. Replay through the commit, then confirm a conflict and
verify the Work badge and Merge removal together. Separately disconnect
while ready, skew the wall clock and cross the evidence deadline. The
rank must expire. Finally narrow a grant mid-search on a shared host.
A late reply must restore neither badges nor workload counts.

## Demo walkthrough and review evidence

On 2026-12-17, Playwright served the [build](build.ts) from memory at a
loopback address to headless Chrome 159.0.8154.107 with outside requests
blocked. Desktop viewports were 1440 × 900 and 1920 × 1080. Emulated phone
viewports were 320 × 640 and 390 × 844. In light and dark themes, Work,
Work detail 79, Merge selections 83 and 88, Inbox 46 and Health all rendered
without document-level horizontal overflow. The demo remains an offline
visual reference under its [scorecard](../relay-dashboard.scorecard.md).
The [rubric](../rubric.md) requires more than the following samples for
hosted acceptance.

| Review area | Observed in the demo | Required before hosted acceptance |
| --- | --- | --- |
| Truth and scenarios | Work found Account schema and its round slider moved from 20 to 19. Merge let the alternative pick move first and enter preview. Inbox started with a suggested answer selected. Changing it, previewing, simulating Send and simulating the station produced separate receipts. Health flagged partial coverage and selecting Pine showed the stale report cutoff. | Require an explicit selection even for the recommended answer. Keep unavailable history and speculative merge impact out of live totals. Preserve stale and partial labels. |
| Keyboard | At widths 390 and 1440 in dark mode, Tab reached every visible enabled link, button, input, select and summary enumerated on those routes, counting the checked radio as its group stop. Each had a nonzero focus outline. Arrow keys, typing and Enter exercised the interactions above. | Verify focus order, clipping and restoration through live refreshes and dialogs, both themes, keyboard-only Cmd-K and physical phone input. Reachability alone cannot establish operability for every control. |
| Contrast | axe-core 4.14.0 reported no definite text contrast failures but left gradients and other pairs unresolved. At widths 390 and 1440, comparing computed opaque text colors against rendered background pixels at the center of visible text rectangles with glyphs hidden gave minimum sampled ratios of 5.60 to 1 in light and 6.79 to 1 in dark. | Check all remaining pairs, including graphics, disabled and interactive states. Verify status meaning in greyscale. Preserve the separate failure, conflict and missing-data symbols. Provide text for chart segments whose host identity otherwise depends on color. |
| Disconnection and authority | With browser networking disabled at widths 390 and 1440, local Merge preview remained usable and survived reconnect. The demo has no grant or feed and no stopped-fleet switch. Its stale host fixture exercises reporting age only. | Run the split, expiry, stopped-fleet and revocation cases above with protocol fixtures and then the live hub. Reconnect must never revive stale authority. Repeat on physical phones, including unlock failure and a phone token lacking merge rights. |

Suggested refinements include preserving the selected graph node when
switching to the narrow list and offering an explicit link from a stale
host badge to its Health card. Neither changes permissions or readiness.
