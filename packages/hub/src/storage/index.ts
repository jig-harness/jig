import { baseMergeabilityOperations } from "./base-mergeability.ts";
import { pullReadinessOperations } from "./pull-readiness.ts";
import { startupSnapshot } from "./program.ts";
import {
  connect,
  gatedWriter,
  type ListenerStorageConfig,
  readHead,
} from "./connection.ts";
import { directoryOperations } from "./directory.ts";
import { hostOperations } from "./host.ts";
import { inventoryOperations } from "./inventory.ts";
import { outboundOperations } from "./outbound.ts";
import { sourceItemOperations } from "./source-items.ts";
import { sourceGapOperations } from "./source-gaps.ts";
import { deliveryReceiptOperations } from "./delivery-receipts.ts";
import { linearListingOperations } from "./linear-listing-progress.ts";
import { sourceListingOperations } from "./source-listing.ts";
import { sourceReadOperations } from "./source-reads.ts";
import { sourceBindingReads } from "./source-bindings.ts";
import { sourceOperations } from "./source.ts";
import { workOperations } from "./work.ts";

export {
  type EvidenceOf,
  type OpenSourceWork,
  subjectId,
} from "./source-bindings.ts";
export {
  type GiveBackState,
  giveBackStopId,
  type LeftOpen,
} from "./source-give-back.ts";
export {
  type ConfiguredRepository,
  type Decision,
  HubStorageError,
  type HubStorageErrorCode,
  type ListenerStorageConfig,
  type StorageRefusal,
} from "./connection.ts";
export type { DirectoryGrant, GrantPropagation } from "./directory.ts";
export type { RepoHoldLabels } from "./repo-hold-labels.ts";
export {
  type CheckedHost,
  hostPartition,
  repoPartition,
  trackerPartition,
} from "./records.ts";
export type {
  SourceObservation,
  SourcePosition,
  WebhookDelivery,
} from "./source.ts";
export * from "./source-model.ts";
export type { LinkedPull } from "./linked-pulls.ts";
export { inventoryTarget } from "./inventory-records.ts";
export type { OwnerLease } from "./owner-leases.ts";
export type {
  ExclusiveTarget,
  WorkClaim,
  WorkControl,
  WorkOffer,
} from "./work.ts";

/** Open a provisioned SQLite adapter before independent authority is enabled. */
export function openHubStorage(config: ListenerStorageConfig) {
  const { sqlite, db } = connect(config);
  const mutate = gatedWriter(db);
  const { breakerRecord, decideBreaker, grantOutbound } = outboundOperations(
    db,
    mutate,
  );
  return {
    ...directoryOperations(db, mutate),
    ...sourceBindingReads(db),
    ...sourceOperations(db, mutate),
    ...baseMergeabilityOperations(db, mutate),
    ...sourceReadOperations(db, mutate),
    ...sourceItemOperations(db),
    ...sourceGapOperations(db),
    ...deliveryReceiptOperations(db),
    ...sourceListingOperations(db),
    ...linearListingOperations(db, mutate),
    ...pullReadinessOperations(db),
    ...inventoryOperations(db, mutate),
    ...hostOperations(mutate),
    ...workOperations(db, mutate, undefined, config),
    breakerRecord,
    decideBreaker,
    grantOutbound,
    startupSnapshot: () => startupSnapshot(sqlite),
    partitionHead: (partition: string) => readHead(db, partition),
    [Symbol.dispose]: () => sqlite.close(),
  };
}

export type HubStorage = ReturnType<typeof openHubStorage>;

export type { HubRecoveryOptions } from "./recover.ts";
export { rehearseRecovery } from "./rehearsal.ts";
export { recoverHubStorage, type RecoveredHubStorage } from "./recovered.ts";
export type {
  ConnectorOutcome,
  ConnectorRequest,
} from "./connector-write.ts";
export type {
  OutboundDecision,
  OutboundGrant,
  OutboundGrantAnswer,
  OutboundKey,
} from "./outbound.ts";
export type {
  OfferedWork,
  OfferPosition,
  OfferTerms,
  PickupRecord,
} from "./offers.ts";
export type {
  InboxMessageTerms,
  StoredInboxMessage,
} from "./inbox-messages.ts";
export type {
  OwnerPriorities,
  OwnerPrioritiesTerms,
} from "./owner-priorities.ts";
export type { KeptPickup, PickupIssue, PickupWork } from "./pickups.ts";
export type {
  IssueStart,
  NamedIssue,
  PriorityFacts,
} from "./priority-facts.ts";
export type { KeyedWorkClaim, WorkClaimReceipt } from "./claim.ts";
export type {
  AdmissionReceipt,
  ConsumeEffect,
  EffectAttempt,
  EffectReservation,
} from "./effects.ts";
export { burnAttestationBytes } from "@jig/protocol/effect-journal";
export type { BurnTip } from "./burn.ts";
export type { BurnSettlement, EffectSettlement } from "./settlement.ts";
export type { EffectEvidence } from "./evidence.ts";
export type {
  HostWorkResult,
  WorkResult,
  WorkResultReceipt,
} from "./result.ts";
export type {
  RequestReason,
  RequestReasonRemovalAudit,
} from "./request-reason.ts";
export type {
  StoredViewerRequest,
  StoredWorkAttribution,
  ViewerReplayRecord,
  ViewerWorkAction,
  ViewerWorkDecision,
  ViewerWorkRecord,
  ViewerWorkRows,
  ViewerWorkState,
} from "./control.ts";
export type {
  FeedChanges,
  FeedPosition,
  SnapshotKey,
  SnapshotPage,
  SnapshotRow,
} from "./feed.ts";
export { SNAPSHOT_LIFETIME_MS } from "./feed.ts";
export type {
  LinkedItem,
  LinkedItems,
  PublishedLink,
  WorkAttempt,
  WorkItem,
  WorkItems,
} from "./work-items.ts";
export { asksOneMoreRound } from "./one-more-round.ts";
export { sourceItemOf, workIdOf } from "./work-id.ts";
export type { StoredSession, StoredViewer, ViewerTerms } from "./viewers.ts";
export type {
  BoundRepository,
  MeasurementReader,
} from "./measurement/boundary.ts";
export type { ConfirmedCharge } from "./measurement/charges.ts";
export type { MedianValue } from "./measurement/cycle-times.ts";
export type { MeasuredRow } from "./measurement/measured-row.ts";
export type {
  EvidenceQuery,
  MeasuredGroup,
  MeasuredValue,
  PeriodQuery,
} from "./measurement/reads.ts";
export type { ReviewPage, ReviewResponse } from "./measurement/review.ts";
export type {
  TakeoverAnswer,
  TakeoverRefusal,
  TakeoverTerms,
} from "./take-over-pull.ts";
