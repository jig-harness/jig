# Which facts does each assessment depend on?

An assessment is only as good as the facts beneath it. If nobody records
who produced a fact, when it happened and which revision replaced it,
a later correction is counted twice, or a lost record is mistaken for
zero. This [fact matrix](../../GLOSSARY.md#fact-matrix) lists every fact
that delivery measurement, review response, verification coverage and
change quality depend on, following the
[capture boundaries](evidence.md#capture-boundaries).

Each row names the producing operation, the stable identity and
correction revision, the source (occurrence) and observation times,
who may read it and how long it is kept, how a gap is shown, and where
the fact lives: a column in [inventory.sql](inventory.sql) or
[authority.sql](authority.sql), or a field path in a
[version 1 schema](../hub-protocol/schemas/registry.json). The decision
column says whether the fact crosses a boundary and the hub stores it
(**Stored**), whether the hub authors or derives it itself (**Local**),
or whether it has no field or column today. A **Deferred** row withholds
its measure until a later step settles it, and an **Unsupported** row
until an authorized producer exists. The
[contract input set](../../GLOSSARY.md#contract-input-set) records each
such row with the measure it withholds, and the
[contract freeze gate](../../GLOSSARY.md#contract-freeze-gate) refuses a
Deferred row for a fact needed from the first deployment. A wire path
reads `file#definition.property`, with `[]` marking
the items of a list.

`bun tools/design/verify-hub-storage.ts` runs the
[matrix check](check-fact-matrix.ts). It fails when a named column or
field path does not exist, a producer is not a registered operation, a
row cites an unknown access or retention code, or a decision falls
outside the four above.

## Access and retention codes

| Code | Access rule |
| --- | --- |
| `tracker` | A grant on the tracker item. Disclosing a required pull also needs a grant on its repository. |
| `repo` | A grant on the repository and pull. |
| `work` | The work partition. A report binds to the authenticated instance, host, attempt and lease; a reader needs a grant on the work's target. |
| `derived` | The intersection of current grants on every input, applied before any count. Totals that could reveal hidden work are suppressed. |

| Code | Retention rule ([measurement horizons](README.md#facts-to-keep-from-cutover)) |
| --- | --- |
| `evidence` | Individual measurements for 28 days from the end of the period. Open-work contributions stay until they transfer once to the merge period. |
| `summary` | Daily totals, denominators and missing counts for 400 days; monthly summaries for 24 months. |
| `current` | A current-state projection replaced by higher source revisions. Its history follows `evidence`. |
| `authority` | Attempts, offers, receipts and replay keys, kept independently of chart expiry. |

## Delivery measurement

What [Delivery Units](../hub-delivery-units.md#before-generating-validators)
need to measure commitment, cost and delivery.

| Fact | Producer | Identity; revision | Source time; observed time | Access; retention | Gap shown as | Location | Decision |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Source notification | `OP-SRC-01`, `OP-SRC-02`, `OP-SRC-03`, `OP-SRC-04` | Source target; source fence | Provider event time; receipt | `tracker`, `repo`, `authority` | A notification only triggers a refresh; it certifies no history | `source_fence.latest`, `invalidation.watermark` | **Local.** Events reach storage through `OP-SRC-05` to `OP-SRC-07`. |
| Workflow transition, including first entry | `OP-SRC-05` | Tracker, item, `eventId`; event `revision` | `occurredAtMs`; observation `observedAtMs` | `tracker`, `evidence` | History `coverage` `partial` or `unknown`; first entry and duration stay null without complete history | `sources.schema.json#trackerObservation.deliveryHistory.events[].state`, `sources.schema.json#trackerObservation.deliveryHistory.coverage`, `observation.occurred_ms`, `observation.observed_ms`, `observation.coverage` | **Stored.** Source states map under a versioned mapping. |
| Scope commitment and required pulls | `OP-SRC-05` | Tracker, item, `eventId` (a correction reuses it); event `revision` | `occurredAtMs` is the effective time; `observedAtMs` | `tracker`, `repo`, `evidence` | An omitted scope event with `partial` coverage, never a smaller set; an empty list is confirmed empty | `sources.schema.json#trackerObservation.deliveryHistory.events[].requiredPulls`, `sources.schema.json#trackerObservation.deliveryHistory.events[].criteriaDigest`, `observation.details` | **Stored.** Inventory links never define the required set. |
| Latest tracker state | `OP-SRC-05` | Tracker, item; `sourceRevision` | `closedAtMs`; `observedAtMs` | `tracker`, `current` | An unseen item stays unknown; the latest state cannot establish a start | `sources.schema.json#trackerObservation.state`, `sources.schema.json#trackerObservation.closedAtMs`, `source_item.source_state`, `source_item.closed_ms` | **Stored.** |
| Merge event and landed range | `OP-SRC-06` | Forge, repository, pull, `landed.eventId`; `landed.revision` | `landed.occurredAtMs`; `observedAtMs` | `repo`, `evidence` | Without `landed` the merge stays unknown; observation time never substitutes | `sources.schema.json#forgeObservation.landed.occurredAtMs`, `sources.schema.json#forgeObservation.landed.beforeSha`, `sources.schema.json#forgeObservation.landed.afterSha`, `observation.occurred_ms`, `observation.details` | **Stored.** A merge proves neither exposure nor a defect. |
| Proposal head and base | `OP-SRC-06` | Repository, pull; `sourceRevision` | None; `observedAtMs` | `repo`, `current` | An unknown head withholds check and review attribution for that pull | `sources.schema.json#forgeObservation.headSha`, `sources.schema.json#forgeObservation.baseSha`, `source_item.head_sha`, `source_item.base_sha` | **Stored.** Never a substitute for the landed range. |
| Change size totals | `OP-SRC-06` | Repository, pull; `sourceRevision` | None; `observedAtMs` | `repo`, `current` | Absent totals stay null | `sources.schema.json#forgeObservation.additions`, `sources.schema.json#forgeObservation.changedFiles`, `source_item.additions`, `source_item.changed_files` | **Stored.** Totals cannot assign edits to areas. |
| Per-area features at merge | Hub, through governed reads under `OP-SRC-03` | Merge event; classification revision | Merge time; read time | `repo`, `evidence` | A lost comparison is a feature gap | None | **Deferred.** No column holds per-area counts, exclusion reasons or the classification revision. |
| Forecast, units and routing at pickup | Hub, claimed under `OP-HOST-04` | Work, offer; expected evidence revision | Offer time; claim receipt | `work`, `authority` | Without an offer the forecast stays unknown | `offer.payload`, `work_order.evidence_rev`, `host.schema.json#workClaimRequest.payload.expectedEvidenceRevision` | **Local.** The hub authored the offer. |
| Grant, launch and wait times | Hub, granting under `OP-HOST-04` and admitting the launch under `OP-EFF-02` | Work, attempt; lease generation | Grant and admission times; none | `work`, `authority` | The grant-to-admission wait stays unknown for an attempt with no consumed launch; an actual launch time stays unknown without launch-start evidence | `attempt.granted_ms`, `effect.consumed_ms` | **Local.** The hub records `attempt.granted_ms` when it creates the attempt and `effect.consumed_ms` when `effect.consume` admits the effect; their difference is the grant-to-admission wait, not a launch time. An actual launch needs separate `launch-started` applied proof or host process evidence (`workerRunId`, `startedAtMs`); the claim carries no time. |
| Launched attempts | Hub, from launch-start evidence | Work, attempt; lease generation | Launch start time; proof receipt | `work`, `authority` | A launched attempt without launch-start evidence or without a complete, confirmed bill withholds totals | `attempt.attempt_no`, `attempt.lease_id`, `attempt.generation`, `work_order.eligibility` | **Local.** The independent expected set for billing completeness requires recorded launch-start evidence for each launched attempt, never durable consumption alone. |
| Run evidence | `OP-HOST-07` | Instance, host, work, attempt, `runId`; none | `completedAtMs`; receipt | `work`, `evidence` | `coverage` `partial` or `unknown`; an unresolved parent leaves the rollup incomplete | `host.schema.json#workResultTerminalPayload.runEvidence.coverage`, `host.schema.json#workResultTerminalPayload.runEvidence.parentRunId`, `observation.run_id`, `observation.parent_id`, `observation.coverage` | **Stored.** |
| Run report correction | `OP-HOST-07` | Run; none on the wire | None; receipt | `work`, `evidence` | A later report that changes the same run is disputed | None | **Deferred.** Run evidence has no correction revision, so a coverage change cannot be ordered. |
| Provider charge | `OP-HOST-07` | Provider, account, `chargeId`; charge `revision` | `occurredAtMs`; report `completedAtMs` | `work`, `evidence` | A missing report or a conflicted charge withholds totals, never zero | `host.schema.json#workResultTerminalPayload.runEvidence.charges[].amountMicros`, `host.schema.json#workResultTerminalPayload.runEvidence.charges[].revision`, `charge.amount_micro`, `charge.revision`, `charge.conflicted`, `charge.merge_ms` | **Stored** after verification. Each report stays an observation. |
| Billing ownership and attribution | None | Provider account; none | None; none | `work`, `authority` | Confirmed spend withheld; reported amounts shown apart | None | **Unsupported.** No billing producer exists at cutover and this contract adds none. The replay assumes verified attribution. |
| Token usage lines | `OP-HOST-07` | Report, ordinal; report revision | `startedAtMs` and `endedAtMs`; receipt | `work`, `evidence` | Absent lines leave token totals null | `host.schema.json#workResultTerminalPayload.usage.tokenBreakdown[].inputTokens`, `token_line.input_tokens`, `token_line.started_ms` | **Stored.** Estimates stay apart from bills. |
| Acceptance verdict | `OP-HOST-15` offer; the hub's published disposition | Work, `evidenceRevision`; none | Settlement time; receipt | `work`, `tracker`, `authority` | A completed acceptance task is not a verdict; no settled `accepted` record leaves acceptance unknown; a verdict on older evidence cannot cover the revised scope | `host.schema.json#dutyEpicAcceptTarget.epicId`, `work_order.evidence_rev`, `event_record.body` | **Local.** The hub authors the verdict and its settlement in its `published-verdict` `event_record` family and the offer in its `offered-scope` family, both [registered](README.md#event-record-families) as hub records with no wire form. `workResultTerminalPayload` reports task completion only, never the disposition. |
| Scope named on the verdict | Hub, when it offers `OP-HOST-15` | Work, `evidenceRevision`; scope event `revision` | Offer time; none | `work`, `authority` | A verdict on an evidence revision with no offer record covers no scope | `event_record.body`, `work_order.evidence_rev` | **Local.** The hub's `offered-scope` record binds a verdict to the scope event and criteria digest its evidence revision carried. The result never names a scope. |
| Replay receipt time | Hub, for every operation | Caller, operation, idempotency key; none | None; receipt | `work`, `authority` | Never missing for a recorded key | `replay.retry_key`, `replay.received_ms` | **Local.** The hub records when it first accepted each replay key. |
| Provider delivery identity | `OP-SRC-01`, `OP-SRC-02` | Authenticated payload identity; source revision (the provider delivery ID is a diagnostic hint) | None; receipt | `tracker`, `repo`, `authority` | Past its replay horizon a redelivery is matched by authenticated content only | `event_record.entity`, `event_record.binding`, `event_record.body`, `event_record.occurred_ms` | **Local.** The hub's `delivery` `event_record` family deduplicates and invalidates by authenticated payload identity (repository and pull IDs, action, stable review or request identity, signed fields and body digest) and retains the unsigned provider delivery ID only as a diagnostic correlation hint; `replay.message_id` is the protocol message ID, not the provider's. |
| Delivery Unit count | Hub | Epic; unit function revision | Acceptance time; none | `derived`, `summary` | Unscored work stays unscored; an accepted-epic count is never a unit count | None | **Deferred.** Derived later from the facts above. The replay counts accepted epics apart and withholds units and cost per unit. |

## Review response

What [managed review](../hub-managed-review.md#before-generating-validators)
needs to show which head a review covered and how findings were answered.

| Fact | Producer | Identity; revision | Source time; observed time | Access; retention | Gap shown as | Location | Decision |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Review submission | `OP-SRC-06`, refreshed by `OP-SRC-03` | Forge, repository, pull, `eventId`, `reviewId`; event `revision` | `occurredAtMs`; `observedAtMs` | `repo`, `evidence` | `reviewedHeadSha` null for an unknown head; approval `coverage` `partial` | `sources.schema.json#forgeObservation.approvalEvidence.events[].reviewedHeadSha`, `sources.schema.json#forgeObservation.approvalEvidence.events[].actorId`, `observation.event_id`, `observation.external_actor_id`, `observation.principal_id` | **Stored.** Never carried to another head. |
| Review request | `OP-SRC-06` | `requestId`; event `revision` | `occurredAtMs`; `observedAtMs` | `repo`, `evidence` | An unknown requested commit stays unknown | `sources.schema.json#forgeObservation.approvalEvidence.events[].requestedHeadSha`, `observation.details` | **Stored.** |
| Approval decision | `OP-SRC-06` | Pull; `sourceRevision` and `requirementsDigest` | `decisionChangedAtMs`; `observedAtMs` | `repo`, `current` | `approval_coverage` `partial` or `unknown`; a cleared expiry | `sources.schema.json#forgeObservation.approvalEvidence.forgeDecision`, `sources.schema.json#forgeObservation.approvalEvidence.requirementsDigest`, `source_item.forge_decision`, `source_item.approval_rev`, `source_item.approval_expires`, `event_record.body` | **Stored.** |
| Review page inventory | Hub, sent under `OP-HOST-08` | `inventoryDigest`, offset; evidence revision | None; `serverTimeMs` | `repo`, `work`, `current` | A changed digest or truncated page invalidates the page | `host.schema.json#worldReadReply.payload.reviewPage.inventoryDigest`, `host.schema.json#worldReadReply.payload.evidenceRevision`, `query_snapshot.query_digest`, `query_snapshot.valid_until` | **Local.** Summary-only and paged responses are verified separately. |
| Summary finding | `OP-SRC-03`, carried by `OP-HOST-08` | Source kind, `sourceId`, `findingId`; `sourceRevision` | None; page time | `repo`, `evidence` | An edited summary changes the inventory | `host.schema.json#worldReadReply.payload.summaryFindings[].sourceRevision`, `host.schema.json#worldReadReply.payload.summaryFindings[].authorId`, `observation.details` | **Stored.** |
| Finding time and checked head | `OP-SRC-03` | Finding; none | None; none | `repo`, `evidence` | Only the page's head binds a finding | None | **Deferred.** Summary findings carry no occurrence time or reviewed commit. |
| Thread state | `OP-SRC-03`, stored with the read of the pull request and carried by `OP-HOST-08`; count in `OP-SRC-06` | `threadId`; `threadRevision`, for a source read the time of the first read that found the change | Comment `createdAtMs`; page time | `repo`, `evidence` | A thread count alone proves no coverage; an incomplete page is `partial` | `host.schema.json#worldReadReply.payload.threads[].threadRevision`, `host.schema.json#worldReadReply.payload.threads[].comments[].createdAtMs`, `sources.schema.json#forgeObservation.unresolvedThreadCount`, `source_item.unresolved`, `observation.details` | **Stored.** |
| Response proposal | `OP-WORK-04` | Work, attempt, thread or finding; `evidenceRevision` | None; receipt | `work`, `evidence` | A proposal is not a disposition | `worker.schema.json#reviewProposedReply.payload.threadOutcomes[].disposition`, `worker.schema.json#reviewProposedReply.payload.summaryOutcomes[].disposition`, `observation.details` | **Stored.** The columns of `attempt` hold the proposal as a whole, not its answers. |
| Response and reviewer spend | `OP-HOST-07` | Run `stage`; charge `revision` | `completedAtMs`; receipt | `work`, `evidence` | As for provider charges | `host.schema.json#workResultTerminalPayload.runEvidence.stage`, `observation.details` | **Stored.** Reconciled separately by stage. |
| Enrolled reviewer verdict per requirement | None | None | None; none | `repo`, `authority` | Convergence stays unknown | None | **Unsupported** until a later extension adds authenticated reviewer results. |

## Verification coverage

What the [verification assessment](../hub-verification-assessment.md#before-generating-validators)
needs to tell an intended check from an observed run and a claim.

| Fact | Producer | Identity; revision | Source time; observed time | Access; retention | Gap shown as | Location | Decision |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Expected checks and why they apply | Hub | Policy, base, candidate, catalog; their revisions | None; none | `derived`, `evidence` | The obligation map stays unknown | None | **Deferred.** Derived locally in a later trial; no column holds the expected set or its reasons. |
| Reported check state | `OP-SRC-07` | Repository, provider, `runId`, `checkName`, `runAttempt`; `sourceRevision` | None; `observedAtMs` | `repo`, `evidence` | A missing observation leaves the status null, never passed | `sources.schema.json#ciObservation.status`, `sources.schema.json#ciObservation.headSha`, `observation.observed_ms`, `observation.occurred_ms` | **Stored** with a null occurrence time. |
| Check transition time | `OP-SRC-07` | Check run; none | None; none | `repo`, `evidence` | Check waits stay unknown | None | **Deferred.** A check observation carries no start or completion time. |
| Verification receipt | `OP-HOST-07` | Instance, host, work, attempt, `runId`, `checkId`, check attempt; `revision` | None; `observedAtMs` | `work`, `evidence` | Run `coverage` `partial`; an equal revision with different content is disputed | `host.schema.json#workResultTerminalPayload.runEvidence.verification[].headSha`, `host.schema.json#workResultTerminalPayload.runEvidence.verification[].treeDigest`, `host.schema.json#workResultTerminalPayload.runEvidence.verification[].policyDigest`, `host.schema.json#workResultTerminalPayload.runEvidence.verification[].revision`, `observation.revision`, `observation.details` | **Stored.** Never transferred to another head, tree or policy. |
| Check artifact identity | `OP-HOST-07` | `artifactDigest`; receipt `revision` | None; `observedAtMs` | `work`, `evidence` | A digest cannot establish an unavailable report | `host.schema.json#workResultTerminalPayload.runEvidence.verification[].artifactDigest`, `observation.details` | **Stored.** |
| Applied context | `OP-HOST-07` | Report, ordinal, `bundleId`; digest | None; receipt | `work`, `evidence` | Absent bundles stay unknown | `host.schema.json#workResultTerminalPayload.executionMeta.appliedContextBundles[].digest`, `applied_bundle.digest`, `applied_bundle.bundle_id` | **Stored.** |
| Input provenance | None | Dependency, tool or generated artifact; none | None; none | `work`, `evidence` | Marked missing | None | **Unsupported.** Only local command records hold it. |
| Exercised assertions and case details | None | Case; none | None; none | `work`, `evidence` | Marked unavailable | None | **Unsupported.** A check status cannot identify exercised assertions. |
| Producing lease generation | Hub | Attempt; generation | None; none | `work`, `authority` | A report without the granted lease is refused | `attempt.generation`, `observation.generation`, `host.schema.json#workResultTerminalPayload.leaseId` | **Local.** |

## Change quality

What the [quality assessment](../hub-quality-assessment.md#before-generating-validators)
needs beyond the delivery facts above.

| Fact | Producer | Identity; revision | Source time; observed time | Access; retention | Gap shown as | Location | Decision |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Scope revisions and landed range | `OP-SRC-05`, `OP-SRC-06` | As in delivery measurement | As in delivery measurement | `tracker`, `repo`, `evidence` | As in delivery measurement | `observation.details`, `sources.schema.json#forgeObservation.landed.afterSha` | **Stored.** Shared with delivery measurement. |
| Finding severity | None | Finding; none | None; none | `repo`, `evidence` | Unknown | None | **Deferred.** No field carries severity. |
| Correction and revert links | None | Change pair; none | None; none | `repo`, `evidence` | Unknown | None | **Deferred.** No field links a change to the one it corrects or reverts. |
| Execution identity | `OP-HOST-07` | Run; report | `durationMs`; receipt | `work`, `evidence` | Absent fields stay unknown | `host.schema.json#workResultTerminalPayload.executionMeta.procedure`, `host.schema.json#workResultTerminalPayload.executionMeta.model`, `host.schema.json#workResultTerminalPayload.executionMeta.effort`, `observation.details` | **Stored.** |
| Parent and child runs | `OP-HOST-07` | `runId`, `parentRunId`; none | `completedAtMs`; receipt | `work`, `evidence` | An incomplete run graph keeps coverage unknown; inclusive parent totals never add to children | `host.schema.json#workResultTerminalPayload.runEvidence.parentRunId`, `host.schema.json#workResultTerminalPayload.runEvidence.includesChildren`, `observation.parent_id` | **Stored.** |
| Learning signals | `OP-HOST-07` | `signalId`; report | None; receipt | `work`, `evidence` | Advisory only, never a grade | `host.schema.json#workResultTerminalPayload.learningSignals[].category`, `learning_signal.category`, `learning_signal.signal_id` | **Stored.** |
| Deployment, exposure and incidents | None | None | None; none | `derived`, `evidence` | Unknown | None | **Unsupported** until an authorized source exists. |
| Period summaries | Hub | Measure, definition, dimensions; `revision` | Period start; none | `derived`, `summary` | Missing counts are kept; an unrecoverable correction sets the withdrawal time | `period_summary.stats`, `period_summary.revision`, `period_summary.withdrawn_ms` | **Local.** |
