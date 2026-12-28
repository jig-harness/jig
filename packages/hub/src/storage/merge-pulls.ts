import { holds, holdsOn, repositoriesWith } from "../core/viewer/access.ts";
import { publisherBasePending } from "./base-mergeability.ts";
import type { MergeCheckSummary, MergeControl } from "@jig/protocol/contract";
import { type MergeReason, withWorkControls } from "../core/pull-readiness.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { evaluateMergeControls } from "../work/merge-controls.ts";
import { heldElsewhere } from "./drive-rounds.ts";
import { managedPulls } from "./publication.ts";
import type { Queries } from "./connection.ts";
import {
  readEnrollments,
  type StoredEnrollment,
} from "./enrollment-records.ts";
import { branchWishes } from "./merge-branch.ts";
import {
  currentMergeWish,
  readMergeWish,
  type StoredMergeWish,
} from "./merge-wish-rows.ts";
import { comparisonEnd } from "./pull-readiness.ts";
import type { SourceItemView } from "./source-model.ts";
import { standingEnd, standingStatus } from "./standing-merge.ts";
import { mergeReadyOccurrence, workIdOf } from "./work-id.ts";
import { workItemOperations, type WorkItem } from "./work-items.ts";

export interface MergeRepository {
  readonly repositoryId: string;
  readonly repoId: string;
  /** The operator named a registry that says which Hub works it. */
  readonly inRegistry?: boolean;
}

export interface MergeReadiness {
  /** Supplied by trusted Hub components. Missing or expired proof is false. */
  readonly identityReady: boolean;
  readonly check?: MergeCheckSummary;
}

export interface MergeDecisionScope {
  readonly access: ViewerAccess;
  readonly repositories: readonly MergeRepository[];
  readonly computer: boolean;
  readonly nowMs: number;
  readonly epoch: number;
  /** A verified proof for this enrollment, boot and epoch. */
  readonly isolatedHost?: (
    enrollment: Pick<
      StoredEnrollment,
      "hostId" | "boot" | "generation" | "grantRevision"
    >,
    nowMs: number,
    epoch: number,
    db: Queries,
  ) => boolean;
  readonly readiness?: (
    target: Pick<MergeControl, "repoId" | "prNumber" | "headSha">,
    nowMs: number,
    epoch: number,
    db: Queries,
  ) => MergeReadiness;
}

interface Pull {
  readonly repoId: string;
  readonly work: WorkItem;
  readonly pull: WorkItem;
  readonly number: number;
  readonly origins: readonly WorkItem[];
}

export function* mergePulls(
  db: Queries,
  workId: string,
  scope: MergeDecisionScope,
): Generator<Pull> {
  const readable = repositoriesWith(scope.access, "work.read");
  const visible = scope.repositories.filter(({ repoId }) =>
    readable.includes(repoId),
  );
  const ids = visible.map(({ repositoryId }) => repositoryId);
  const items = workItemOperations(db, () => scope.nowMs);
  const work = items.workItem(workId, ids);
  if (!work) return;
  const peers =
    work.item.kind === "pull" ? [work.item] : linkedPulls(items, work, ids);
  const seen = new Set<string>();
  for (const peer of peers) {
    if (peer.kind !== "pull" || !peer.prNumber) continue;
    const id = workIdOf(peer);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const repoId = visible.find(
      ({ repositoryId }) => repositoryId === peer.repositoryId,
    )?.repoId;
    const pull = repoId && items.workItem(id, ids);
    if (repoId && pull)
      yield {
        repoId,
        work,
        pull,
        number: peer.prNumber,
        origins: originsOf(db, items, pull, ids),
      };
  }
}

function linkedPulls(
  items: ReturnType<typeof workItemOperations>,
  work: WorkItem,
  ids: readonly string[],
) {
  const { published, links } = items.linkedItems(work.item, ids);
  return [
    ...published.map(({ peer }) => peer),
    ...links
      .filter(({ relation }) => relation !== "blocked-by")
      .map(({ peer }) => peer),
  ];
}

function originsOf(
  db: Queries,
  items: ReturnType<typeof workItemOperations>,
  pull: WorkItem,
  ids: readonly string[],
) {
  const linked = items
    .linkedItems(pull.item, ids)
    .links.filter(
      ({ relation, peer }) => relation === "closes" && peer.kind === "issue",
    )
    .flatMap(({ peer }) => workIdOf(peer) ?? []);
  return [
    ...new Set([
      ...linked,
      ...managedPulls(db, pull.item).map(({ workId }) => workId),
    ]),
  ].flatMap((workId) => items.workItem(workId, ids) ?? []);
}

function waits(db: Queries, { work, pull, origins }: Pull, nowMs: number) {
  const relevant = [work, pull, ...origins];
  const pending = relevant.flatMap(({ attempt }) =>
    attempt?.terminal === null ? [attempt] : [],
  );
  const controls = relevant.flatMap((item) => item.controls);
  const reasons = [...(pull.pullJudgment?.reasons ?? ["evidence" as const])];
  if (
    publisherBasePending(db, pull.item.partition, pull.item.approval?.baseRef)
  )
    reasons.push("evidence");
  if (pending.some(({ leaseExpiresAtMs }) => leaseExpiresAtMs <= nowMs))
    reasons.push("evidence");
  if (pending.some(({ publication }) => publication?.state === "waiting"))
    reasons.push("human-gate");
  const isWorkedOn =
    pending.length > 0 ||
    heldElsewhere(db, workIdOf(pull.item) ?? "", pull.item, nowMs, true);
  return withWorkControls(reasons, controls, isWorkedOn);
}

function projectCheck(
  check: MergeCheckSummary,
  item: SourceItemView,
  full: boolean,
) {
  const { findings, ...summary } = check;
  return {
    ...summary,
    current:
      check.current &&
      check.headSha === item.headSha &&
      check.baseSha === item.baseSha,
    ...(full && findings ? { findings } : {}),
  };
}

function hostsIsolated(db: Queries, scope: MergeDecisionScope): boolean {
  const { isolatedHost, nowMs, epoch } = scope;
  return readEnrollments(db).every(
    ({ status, role, hostId, boot, generation, grantRevision }) =>
      status !== "active" ||
      role !== "dispatcher" ||
      isolatedHost?.(
        { hostId, boot, generation, grantRevision },
        nowMs,
        epoch,
        db,
      ) === true,
  );
}

function controlsFor(
  db: Queries,
  target: Pull,
  scope: MergeDecisionScope,
  readiness: MergeReadiness | undefined,
  check: MergeCheckSummary | undefined,
  full: boolean,
) {
  const { access, nowMs, computer } = scope;
  const { pull } = target;
  const { state, headSha } = pull.item;
  return evaluateMergeControls(
    {
      permitted: holdsOn(access, "work.merge", target.repoId),
      computer,
      identityReady: readiness?.identityReady === true,
      isolated: readiness?.identityReady === true && hostsIsolated(db, scope),
      closed: state === "closed" || state === "merged",
      reasons: waits(db, target, nowMs),
      ...(pull.pullJudgment?.files ? { files: pull.pullJudgment.files } : {}),
      ...(check ? { check } : {}),
      ...(headSha ? { headSha } : {}),
    },
    full,
  );
}

/** Sending uses the same controls as the browser and rechecks the digest. */
export function canSendWish(
  db: Queries,
  target: Pull,
  scope: MergeDecisionScope,
  record: NonNullable<ReturnType<typeof readMergeWish>>,
) {
  const { item } = target.pull;
  const readiness = scope.readiness?.(
    {
      repoId: target.repoId,
      prNumber: target.number,
      ...(item.headSha ? { headSha: item.headSha } : {}),
    },
    scope.nowMs,
    scope.epoch,
    db,
  );
  const live = liveMergeWish(db, record, item, scope);
  if (live.stage === "ended" || live.headSha !== record.wish.headSha)
    return false;
  if (
    record.wish.mode === "when-ready" &&
    (standingStatus(db, record)?.pending || pullSwitchDisabled(target))
  )
    return false;
  const check = readiness?.check && projectCheck(readiness.check, item, false);
  const controls = controlsFor(db, target, scope, readiness, check, false);
  return (
    item.headSha === record.wish.headSha &&
    item.baseSha === record.baseSha &&
    item.approval?.baseRef === record.baseRef &&
    controls.button === "merge" &&
    controls.protectedPaths?.digest === record.protectedPathsDigest
  );
}

const pullSwitchDisabled = ({ pull }: Pull) =>
  pull.pullJudgment?.files?.whenReady !== true;

/** Read this inside the work decision before treating any instruction as live. */
export function liveMergeWish(
  db: Queries,
  stored: StoredMergeWish,
  item: SourceItemView,
  { epoch, nowMs }: Pick<MergeDecisionScope, "epoch" | "nowMs">,
) {
  const wish = currentMergeWish(stored, epoch, nowMs);
  if (!["waiting", "checking", "sending"].includes(wish.stage)) return wish;
  if (wish.mode === "when-ready") {
    const standing = standingStatus(db, stored);
    const endReason = standingEnd(db, stored, nowMs);
    if (endReason) return { ...wish, stage: "ended" as const, endReason };
    if (standing && !standing.pending)
      return { ...wish, headSha: standing.head };
    return wish;
  }
  // A press stays valid while its base branch moves on: it is pinned to the
  // new base and judged again before it is sent. A live reservation keeps the
  // old base, so it sends nothing there. A new head, another base branch or a
  // hold end the press.
  const waits = wish.mode === "merge";
  const { evidenceRevision, baseRef, baseSha } = stored;
  const endReason = comparisonEnd(db, item, {
    evidenceRevision,
    headSha: wish.headSha,
    baseRef,
    ...(waits ? {} : { baseSha }),
  });
  const reason =
    endReason ??
    (!waits && item.baseSha && item.baseSha !== baseSha
      ? "base-changed"
      : undefined);
  return reason
    ? { ...wish, stage: "ended" as const, endReason: reason }
    : wish;
}

/** The failed checks, open findings and unread facts beside the waits they explain. */
function blockerDetails(
  judgment: Pull["pull"]["pullJudgment"],
): Pick<MergeControl, "failedChecks" | "openFindings" | "unread"> {
  const named = <T>(reason: MergeReason, names: readonly T[] | undefined) =>
    judgment?.reasons.includes(reason) && names?.length ? [...names] : null;
  const failedChecks = named("check-failed", judgment?.failedChecks);
  const openFindings = named("findings", judgment?.openFindings);
  const unread = named("evidence", judgment?.unread);
  return {
    ...(failedChecks && { failedChecks }),
    ...(openFindings && { openFindings }),
    ...(unread && { unread }),
  };
}

function fullMergeDetails(
  { pull, work, origins }: Pull,
  scope: MergeDecisionScope,
) {
  const judgment = pull.pullJudgment;
  const changed = judgment?.changedFiles;
  const inventory = changed?.files;
  const { access, repositories } = scope;
  const operates = ({ item }: WorkItem) =>
    repositories.some(
      ({ repositoryId, repoId }) =>
        repositoryId === item.repositoryId &&
        holdsOn(access, "work.operate", repoId),
    );
  const releases = holds(access, "work.operate")
    ? [
        ...new Map(
          [work, pull, ...origins]
            .filter((held) => held.controls.length && operates(held))
            .map(({ workId, item, order, holds }) => [
              workId,
              {
                workId,
                // What `work.release` compares: the order's, once it has one.
                evidenceRevision:
                  order?.evidenceRevision ?? item.evidenceRevision,
                ...(holds ? { holds: [...holds] } : {}),
              },
            ]),
        ).values(),
      ].slice(0, 20)
    : [];
  return {
    ...(releases.length ? { releases } : {}),
    ...blockerDetails(judgment),
    ...(changed &&
    inventory &&
    inventory.length <= 299 &&
    judgment?.checkDetails
      ? {
          comparison: {
            baseSha: changed.baseSha,
            files: inventory.map(({ path, previousPath }) => ({
              path,
              ...(previousPath ? { previousPath } : {}),
            })),
            checks: [...judgment.checkDetails],
          },
        }
      : {}),
  };
}

function baseQueue(
  db: Queries,
  target: Pull,
  scope: MergeDecisionScope,
): MergeControl["baseQueue"] {
  const { item } = target.pull;
  const { nowMs, epoch } = scope;
  const baseRef = item.approval?.baseRef;
  const repositoryId = item.repositoryId;
  if (
    !baseRef ||
    !repositoryId ||
    !holdsOn(scope.access, "work.merge", target.repoId)
  )
    return undefined;
  const records = branchWishes(db, target.repoId, baseRef, nowMs, epoch);
  const items = workItemOperations(db, () => nowMs);
  const entries: NonNullable<MergeControl["baseQueue"]>["entries"] = [];
  for (const record of records) {
    const entry = branchEntry(
      db,
      record,
      items.workItem(record.pullId, [repositoryId])?.item,
      scope,
    );
    if (!entry) continue;
    if (entries.length === 20) return { entries, more: true };
    entries.push(entry);
  }
  return { entries, more: false };
}

function branchEntry(
  db: Queries,
  record: StoredMergeWish,
  peer: SourceItemView | undefined,
  scope: MergeDecisionScope,
) {
  if (!peer?.prNumber) return undefined;
  const { stage } = liveMergeWish(db, record, peer, scope);
  if (stage === "ended" || stage === "merged") return undefined;
  return {
    workId: record.pullId,
    prNumber: peer.prNumber,
    stage,
    ...(peer.title ? { title: peer.title } : {}),
  };
}

function wishWaits(
  db: Queries,
  stored: StoredMergeWish | undefined,
  waitsFor: MergeControl["waitsFor"],
) {
  return stored?.wish.mode === "when-ready" &&
    standingStatus(db, stored)?.pending
    ? [...new Set([...waitsFor, "jig-working" as const])]
    : waitsFor;
}

export function describeMergePull(
  db: Queries,
  target: Pull,
  scope: MergeDecisionScope,
  full: boolean,
): MergeControl {
  const { nowMs, epoch } = scope;
  const { pull, work, repoId, number } = target;
  const { item } = pull;
  const { headSha, title, approval, evidenceRevision } = item;
  const identity = {
    repoId,
    prNumber: number,
    ...(headSha ? { headSha } : {}),
  };
  const readiness = scope.readiness?.(identity, nowMs, epoch, db);
  const check = readiness?.check && projectCheck(readiness.check, item, full);
  const stored = readMergeWish(db, pull.workId);
  const wish = stored && liveMergeWish(db, stored, item, scope);
  const controls = controlsFor(db, target, scope, readiness, check, full);
  const waitsFor = wishWaits(db, stored, controls.waitsFor);
  const queue = full ? baseQueue(db, target, scope) : undefined;
  const active =
    wish &&
    controls.unavailable !== "not-permitted" &&
    wish.stage !== "ended" &&
    wish.stage !== "merged";
  return {
    ...identity,
    ...(full ? fullMergeDetails(target, scope) : {}),
    ...(queue ? { baseQueue: queue } : {}),
    workId: work.workId,
    occurrenceId: mergeReadyOccurrence(pull.workId, item),
    evidenceRevision,
    ...(approval ? { baseRef: approval.baseRef } : {}),
    ...(title ? { title } : {}),
    ...controls,
    waitsFor,
    ...(active
      ? {
          button: "none",
          whenReady: wish.mode === "when-ready" ? "on" : "unavailable",
        }
      : {}),
    ...(wish ? { wish } : {}),
    ...(check ? { check } : {}),
  };
}

/** A switch follows the latest proved head and re-enters the queue against the
 * current base tip; a single press keeps its head and takes the new tip at its
 * turn. An existing reservation always keeps its pinned target. */
export function standingComparison(
  db: Queries,
  stored: StoredMergeWish,
  scope: MergeDecisionScope,
): StoredMergeWish {
  if (stored.wish.mode === "check-and-merge") return stored;
  const target = mergePulls(db, stored.pullId, scope).next().value;
  if (!target) return stored;
  const { item } = target.pull;
  const wish = liveMergeWish(db, stored, item, scope);
  // A single press ends where it is read, as it always has.
  if (wish.stage === "ended")
    return stored.wish.mode === "when-ready" ? { ...stored, wish } : stored;
  if (
    stored.wish.stage === "sending" &&
    (stored.send?.until ?? 0) > scope.nowMs
  )
    return stored;
  if (
    wish.headSha !== item.headSha ||
    !item.baseSha ||
    stored.baseRef !== item.approval?.baseRef
  )
    return stored;
  if (stored.baseSha === item.baseSha && stored.wish.headSha === wish.headSha)
    return stored;
  return {
    ...stored,
    wish,
    baseSha: item.baseSha,
    evidenceRevision: item.evidenceRevision,
  };
}
