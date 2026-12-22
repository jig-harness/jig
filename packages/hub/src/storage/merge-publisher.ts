import { invalidateBase } from "./base-mergeability.ts";
import { sourceItemOf } from "./work-id.ts";
import type {
  PublisherMergeReply,
  PublisherMergeRequest,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { forgeLoginFor, type ViewerAccess } from "../core/viewer/ports.ts";
import {
  changed,
  type Decision,
  type Queries,
  refuse,
  unchanged,
} from "./connection.ts";
import {
  flightIn,
  flightRank,
  mergePriority,
  unresolvedMerge,
} from "./merge-branch.ts";
import {
  canSendWish,
  type MergeDecisionScope,
  type MergeRepository,
  mergePulls,
  standingComparison,
} from "./merge-pulls.ts";
import {
  availablePublisher,
  proofOf,
  publisherReady,
  recordPublisherProof,
} from "./merge-publisher-proof.ts";
import {
  currentMergeWish,
  noteMergeWait,
  readMergeWishRow,
  type StoredMergeWish,
  wishByRequest,
  withoutWait,
  writeMergeWish,
} from "./merge-wish-rows.ts";
import {
  canonicalJson,
  type CheckedHost,
  decidedNow,
  quarantined,
} from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { checkedGenerationAndGrant } from "./replay.ts";
import { combinationProblem } from "./rollout-gate.ts";
import { repositoryPaused } from "./source-bindings.ts";
import { readEnrollments } from "./enrollment-records.ts";
import { readViewer } from "./viewers.ts";

type Request = PublisherMergeRequest["payload"];
type Reply = PublisherMergeReply["payload"];
type Target = Extract<Reply, { step: "prepare" }>["target"];
type Result = Decision & { readonly payload?: Reply };
type Offered = Extract<Decision, { ok: true }> & { readonly payload: Reply };

interface MergePublisherHost extends CheckedHost {
  readonly authorityGeneration: number;
  readonly generation: number;
  readonly repositories: readonly string[];
}

interface Context {
  readonly caller: MergePublisherHost;
  readonly repositories: readonly MergeRepository[];
  readonly readiness?: MergeDecisionScope["readiness"];
  readonly epoch: number;
  readonly random: () => string;
}

function wireTarget(
  record: StoredMergeWish,
  repositories: readonly MergeRepository[],
): Target | undefined {
  const repository = repositories.find(
    ({ repoId }) => repoId === record.repoId,
  );
  const number = Number(record.pullId.split(":").at(-1));
  if (
    !repository ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    number > 99_999_999
  )
    return undefined;
  return {
    actionKind: "merge.send",
    repo: record.repoId,
    repositoryId: repository.repositoryId,
    prNumber: number,
    headSha: record.wish.headSha,
    baseSha: record.baseSha,
    baseRef: record.baseRef,
    requestId: record.wish.requestId,
    forgeLogin: record.wish.askedBy,
  };
}

function requester(
  db: Queries,
  record: StoredMergeWish,
  nowMs: number,
): ViewerAccess | undefined {
  const grant = readViewer(db, record.principalId);
  if (
    grant?.status !== "active" ||
    grant.principalKind !== "human" ||
    grant.expiresAtMs <= nowMs ||
    forgeLoginFor(grant, record.repoId) !== record.wish.askedBy ||
    !grant.repositories.includes(record.repoId) ||
    !grant.capabilities.includes("work.merge")
  )
    return undefined;
  return {
    instanceId: "",
    principalId: grant.principalId,
    principalKind: "human",
    audience: "browser",
    grantRevision: grant.grantRevision,
    grantExpiresAtMs: grant.expiresAtMs,
    scopeDigest: "",
    repositories: grant.repositories,
    capabilities: grant.capabilities,
    teamIds: [],
    visibleHostIds: [],
    fleetScope: "none",
  };
}

function scopeFor(context: Context, access: ViewerAccess): MergeDecisionScope {
  const { repositories, epoch, caller } = context;
  return {
    access,
    repositories,
    epoch,
    nowMs: caller.nowMs,
    computer: true,
    readiness: (target, nowMs, activeEpoch, tx) => ({
      ...context.readiness?.(target, nowMs, activeEpoch, tx),
      identityReady: availablePublisher(target.repoId, nowMs, activeEpoch, tx),
    }),
    isolatedHost: (host, nowMs, activeEpoch, tx) =>
      proofOf(tx, host, nowMs, activeEpoch) !== undefined,
  };
}

function liveEvidence(
  db: Queries,
  record: StoredMergeWish,
  scope: MergeDecisionScope,
) {
  for (const target of mergePulls(db, record.workId, scope)) {
    if (
      target.pull.workId === record.pullId &&
      canSendWish(db, target, scope, record)
    )
      return (
        target.pull.pullJudgment?.fingerprint && {
          revision: target.pull.item.evidenceRevision,
          fingerprint: target.pull.pullJudgment.fingerprint,
        }
      );
  }
  return undefined;
}

function endAccess(
  db: Queries,
  stored: StoredMergeWish,
  nowMs: number,
): Offered {
  writeMergeWish(db, {
    ...stored,
    wish: {
      ...stored.wish,
      stage: "ended",
      endReason: "access-ended",
      settledAtMs: nowMs,
    },
  });
  return { ...changed, payload: { step: "settled" } };
}

const PAGE_SIZE = 50;
/** No host can still be sending this long after its reservation ended. */
const UNCONFIRMED_MS = 10 * 60_000;

function candidates(
  db: Queries,
  repositories: readonly string[],
  nowMs: number,
  epoch: number,
  afterRequestId: string | undefined,
) {
  return db.all<{ body: string; request_id: string }>(sql`
    WITH ordered AS (
      SELECT body, request_id, pull_id,
        ${flightRank(nowMs, epoch)} AS flight,
        ${mergePriority} AS priority,
        CAST(json_extract(body,'$.wish.askedAtMs') AS INTEGER) AS asked
      FROM merge_wish WHERE p='work'
      AND json_extract(body,'$.repoId') IN (SELECT value FROM json_each(${canonicalJson(repositories)}))
      AND (${unresolvedMerge} OR (json_extract(body,'$.wish.stage') IN ('waiting','sending')
          AND CAST(json_extract(body,'$.epoch') AS INTEGER)=${epoch}
          AND COALESCE(CAST(json_extract(body,'$.send.retryAfter') AS INTEGER),0)<=${nowMs}))
    ), marker AS (
      SELECT flight, priority, asked, pull_id FROM ordered WHERE request_id=${afterRequestId ?? null}
    )
    SELECT body, request_id FROM ordered
      WHERE NOT EXISTS (SELECT 1 FROM marker)
        OR (flight, priority, asked, pull_id) > (SELECT flight, priority, asked, pull_id FROM marker)
      ORDER BY flight, priority, asked, pull_id LIMIT ${PAGE_SIZE + 1}`);
}

/** A host that sends no merges only records its proof: it is offered
 * nothing. */
function poll(
  db: Queries,
  request: Extract<Request, { step: "poll" | "report" }>,
  context: Context,
): Result {
  const { caller, epoch } = context;
  const { nowMs } = caller;
  if (request.step === "report")
    return {
      ...(recordPublisherProof(db, caller, request, epoch, nowMs)
        ? changed
        : unchanged),
      payload: { step: "idle" },
    };
  const allowed = request.repositories.filter((repo) =>
    caller.repositories.includes(repo),
  );
  const recorded = recordPublisherProof(
    db,
    caller,
    { ...request, repositories: allowed },
    epoch,
    nowMs,
  );
  const proof = proofOf(db, caller, nowMs, epoch);
  const enabled = !!proof && publisherReady(db, proof, nowMs);
  const available = request.forRepository
    ? allowed.filter((repo) => repo === request.forRepository)
    : allowed;
  const flights = new Map<string, boolean>();
  const page = candidates(db, available, nowMs, epoch, request.afterRequestId);
  for (const row of page.slice(0, PAGE_SIZE)) {
    const record = readMergeWishRow(row);
    const offer = record && offerWish(db, record, context, enabled, flights);
    if (offer) return recorded ? { ...offer, changed: true } : offer;
  }
  const nextRequestId =
    page.length > PAGE_SIZE ? page[PAGE_SIZE - 1]?.request_id : undefined;
  return {
    ...(recorded ? changed : unchanged),
    payload: { step: "idle", ...(nextRequestId ? { nextRequestId } : {}) },
  };
}

function offerWish(
  db: Queries,
  record: StoredMergeWish,
  context: Context,
  enabled: boolean,
  flights: Map<string, boolean>,
): Offered | undefined {
  const { caller, epoch, repositories } = context;
  const { hostId, nowMs } = caller;
  const active = currentMergeWish(record, epoch, nowMs);
  if (active.stage === "ended") {
    writeMergeWish(db, { ...record, wish: active });
    return { ...changed, payload: { step: "settled" } };
  }
  const live = active.stage === "waiting" || active.stage === "sending";
  const access = live ? requester(db, record, nowMs) : undefined;
  if (live && !access) return endAccess(db, record, nowMs);
  const scope = access && scopeFor(context, access);
  const current = scope ? standingComparison(db, record, scope) : record;
  if (current !== record) writeMergeWish(db, current);
  if (current.wish.stage === "ended")
    return { ...changed, payload: { step: "settled" } };
  const offer = prepareWish(db, current, repositories, {
    hostId,
    nowMs,
    epoch,
    enabled,
    flights,
    scope,
  });
  return offer
    ? current === record
      ? offer
      : { ...offer, changed: true }
    : current === record
      ? undefined
      : { ...changed, payload: { step: "settled" } };
}

function prepareWish(
  db: Queries,
  record: StoredMergeWish,
  repositories: readonly MergeRepository[],
  {
    hostId,
    nowMs,
    epoch,
    enabled,
    flights,
    scope,
  }: {
    hostId: string;
    nowMs: number;
    epoch: number;
    enabled: boolean;
    flights: Map<string, boolean>;
    scope?: MergeDecisionScope | undefined;
  },
): Offered | undefined {
  const target = wireTarget(record, repositories);
  if (!target) return undefined;
  const { stage } = currentMergeWish(record, epoch, nowMs);
  if (
    (stage === "verifying" || stage === "needs-person") &&
    record.send &&
    (record.send.hostId === hostId || enabled)
  )
    return {
      ...unchanged,
      payload: { step: "verify", reservation: record.send.reservation, target },
    };
  if (stage !== "waiting" && stage !== "sending") return undefined;
  if (
    !scope ||
    !enabled ||
    (stage === "sending" && (record.send?.until ?? 0) > nowMs)
  )
    return undefined;
  const branch = JSON.stringify([record.repoId, record.baseRef]);
  const blocked = flights.get(branch) ?? flightIn(db, record, nowMs, epoch);
  flights.set(branch, blocked);
  if (
    !blocked &&
    !repositoryPaused(db, repositories, target.repositoryId, epoch) &&
    liveEvidence(db, record, scope)
  )
    return { ...unchanged, payload: { step: "prepare", target } };
  return undefined;
}

function decideSend(
  db: Queries,
  request: Extract<Request, { step: "reserve" | "consume" }>,
  stored: StoredMergeWish,
  context: Context,
): Result {
  const { caller, epoch } = context;
  const { nowMs } = caller;
  const proof = proofOf(db, caller, nowMs, epoch);
  const target = wireTarget(stored, context.repositories);
  if (
    !proof?.repositories.includes(stored.repoId) ||
    !target ||
    repositoryPaused(db, context.repositories, target.repositoryId, epoch)
  )
    return refuse("effect-forbidden");
  const { stage } = currentMergeWish(stored, epoch, nowMs);
  if (stage === "verifying" || stage === "merged" || stage === "needs-person")
    return refuse("already-consumed");
  if (stage !== "waiting" && stage !== "sending")
    return refuse("effect-forbidden");
  const access = requester(db, stored, nowMs);
  if (!access) return endAccess(db, stored, nowMs);
  if (!publisherReady(db, proof, nowMs)) return refuse("effect-forbidden");
  if ((stored.send?.retryAfter ?? 0) > nowMs) return refuse("effect-forbidden");
  const evidence = liveEvidence(db, stored, scopeFor(context, access));
  if (
    !evidence ||
    evidence.fingerprint !== request.evidence ||
    flightIn(db, stored, nowMs, epoch)
  )
    return refuse("stale-revision");
  if (request.step === "consume")
    return consume(
      db,
      stored,
      request,
      target,
      caller,
      evidence.revision,
      proof.identity,
    );
  return reserve(
    db,
    stored,
    target,
    request.evidence,
    evidence.revision,
    context,
    proof.identity,
  );
}

function reserve(
  db: Queries,
  stored: StoredMergeWish,
  target: Target,
  fingerprint: string,
  revision: number,
  context: Context,
  identity: "app" | "publisher",
): Result {
  const { caller } = context;
  const { hostId, nowMs } = caller;
  if (stored.wish.stage === "sending" && (stored.send?.until ?? 0) > nowMs)
    return refuse("exclusive-target-conflict");
  const send = {
    hostId,
    boot: caller.boot,
    revision,
    reservation: context.random(),
    evidence: fingerprint,
    until: nowMs + 30_000,
    tries: stored.send?.tries ?? 0,
    preHandoffMisses: stored.send?.preHandoffMisses ?? 0,
    identity,
  };
  writeMergeWish(db, {
    ...stored,
    send,
    wish: { ...withoutWait(stored.wish), stage: "sending" },
  });
  return {
    ...changed,
    payload: { step: "reserved", reservation: send.reservation, target },
  };
}

function consume(
  db: Queries,
  stored: StoredMergeWish,
  request: Extract<Request, { step: "consume" }>,
  target: Target,
  caller: MergePublisherHost,
  revision: number,
  identity: "app" | "publisher",
): Result {
  const { send, wish } = stored;
  if (
    wish.stage !== "sending" ||
    !send ||
    send.hostId !== caller.hostId ||
    send.boot !== caller.boot ||
    send.until <= caller.nowMs ||
    request.reservation !== send.reservation ||
    revision !== send.revision ||
    request.evidence !== send.evidence ||
    identity !== send.identity
  )
    return refuse("stale-revision");
  writeMergeWish(db, {
    ...stored,
    send: { ...send, tries: send.tries + 1 },
    wish: { ...wish, stage: "verifying" },
  });
  return {
    ...changed,
    payload: { step: "admitted", reservation: send.reservation, target },
  };
}

function settle(
  db: Queries,
  stored: StoredMergeWish,
  request: Extract<Request, { step: "settle" }>,
  caller: MergePublisherHost,
  epoch: number,
): Result {
  const { wish, send } = stored;
  if (!send || send.reservation !== request.reservation)
    return refuse("not-found");
  const { outcome } = request;
  const original = send.hostId === caller.hostId && send.boot === caller.boot;
  const proof = proofOf(db, caller, caller.nowMs, epoch);
  if (
    !original &&
    (!proof?.repositories.includes(stored.repoId) ||
      (outcome.kind !== "merged" && outcome.kind !== "contradicted"))
  )
    return refuse("effect-forbidden");
  if (
    wish.stage !== "verifying" &&
    !(wish.stage === "needs-person" && outcome.kind === "merged")
  )
    return { ...unchanged, payload: { step: "settled" } };
  const time = { settledAtMs: caller.nowMs };
  switch (outcome.kind) {
    case "merged":
      writeMergeWish(db, {
        ...stored,
        wish: {
          ...wish,
          ...time,
          stage: "merged",
          mergeCommitSha: outcome.mergeCommitSha,
        },
      });
      break;
    case "contradicted":
      writeMergeWish(db, {
        ...stored,
        wish: { ...wish, ...time, stage: "needs-person" },
      });
      break;
    case "access-ended":
      return endAccess(db, stored, caller.nowMs);
    case "not-sent":
    case "refused": {
      afterRefusal(
        db,
        stored,
        send,
        outcome.kind === "not-sent",
        caller.nowMs,
        epoch,
      );
      break;
    }
  }
  return { ...changed, payload: { step: "settled" } };
}

function afterRefusal(
  db: Queries,
  stored: StoredMergeWish,
  send: NonNullable<StoredMergeWish["send"]>,
  notSent: boolean,
  nowMs: number,
  epoch: number,
) {
  const { wish } = stored;
  const tries = notSent ? send.tries - 1 : send.tries;
  const misses = (send.preHandoffMisses ?? 0) + Number(notSent);
  const retry =
    notSent &&
    !stored.interrupted &&
    misses < 3 &&
    wish.mode === "when-ready" &&
    tries < 3 &&
    stored.epoch === epoch &&
    wish.endsAtMs > nowMs;
  writeMergeWish(db, {
    ...stored,
    send: {
      ...send,
      tries,
      preHandoffMisses: misses,
      ...(notSent ? { retryAfter: nowMs + 30_000 } : {}),
    },
    wish: retry
      ? { ...wish, stage: "waiting" }
      : {
          ...wish,
          settledAtMs: nowMs,
          stage: "ended",
          endReason: notSent
            ? (stored.interrupted ?? "check-blocked")
            : "forge-refused",
        },
  });
}

/** Only a host that may send merges in the repository says why one waits. */
function noteWait(
  db: Queries,
  stored: StoredMergeWish,
  reason: string,
  caller: MergePublisherHost,
  epoch: number,
): Result {
  const proof = proofOf(db, caller, caller.nowMs, epoch);
  if (!proof?.repositories.includes(stored.repoId))
    return refuse("effect-forbidden");
  const label =
    readEnrollments(db).find(({ hostId }) => hostId === caller.hostId)?.label ||
    caller.hostId;
  const noted = noteMergeWait(db, stored, reason, label.slice(0, 128), {
    epoch,
    nowMs: caller.nowMs,
  });
  return { ...(noted ? changed : unchanged), payload: { step: "idle" } };
}

export function mergePublisherOperations(
  mutate: RecoveryMutation,
  epoch: number,
  now: () => number,
) {
  return {
    acknowledgeMergeContradiction(
      requestId: string,
      actor: string,
      checked: string,
    ) {
      return mutate("work", [], (db): Result => {
        const stored = wishByRequest(db, requestId);
        if (!stored?.send) return refuse("not-found");
        const { send, wish } = stored;
        const atMs = now();
        // A host that stopped between the admission and its answer leaves a
        // wish that GitHub may never confirm.
        const unconfirmed =
          wish.stage === "verifying" && atMs > send.until + UNCONFIRMED_MS;
        if (wish.stage !== "needs-person" && !unconfirmed)
          return refuse("effect-forbidden");
        if (send.acknowledged) return unchanged;
        writeMergeWish(db, {
          ...stored,
          send: { ...send, acknowledged: { actor, checked, atMs } },
          wish: unconfirmed
            ? {
                ...wish,
                stage: "ended",
                endReason: "forge-refused",
                settledAtMs: atMs,
              }
            : wish,
        });
        return changed;
      });
    },
    async publisherMerge(request: Request, context: Omit<Context, "epoch">) {
      let movement:
        | { partition: string; ref: string; sha: string; at: number }
        | undefined;
      const decision = await mutate("work", ["directory"], (db): Result => {
        const caller = decidedNow(context.caller, now);
        if (!checkedGenerationAndGrant(db, caller))
          return refuse("grant-stale");
        if (request.step === "poll" || request.step === "report")
          return poll(db, request, { ...context, caller, epoch });
        const stored = wishByRequest(db, request.requestId);
        if (!stored || !caller.repositories.includes(stored.repoId))
          return refuse("not-found");
        if (request.step === "settle") {
          const result = settle(db, stored, request, caller, epoch);
          const source = sourceItemOf(stored.pullId);
          if (
            result.ok &&
            source &&
            request.outcome.kind === "merged" &&
            (result.changed ||
              (stored.wish.stage === "merged" &&
                stored.wish.mergeCommitSha === request.outcome.mergeCommitSha))
          )
            movement = {
              partition: source.partition,
              ref: stored.baseRef,
              sha: request.outcome.mergeCommitSha,
              at: caller.nowMs,
            };
          return result;
        }
        if (request.step === "waiting")
          return noteWait(db, stored, request.reason, caller, epoch);
        if (quarantined(db, caller.nowMs)) return refuse("quarantine-active");
        const act = request.step === "reserve" ? "start" : "continue";
        if (combinationProblem(db, caller, act))
          return refuse("combination-refused");
        if (request.step === "access-ended") {
          const wish = currentMergeWish(stored, epoch, caller.nowMs);
          const proof = proofOf(db, caller, caller.nowMs, epoch);
          if (
            !proof?.repositories.includes(stored.repoId) ||
            !publisherReady(db, proof, caller.nowMs) ||
            (wish.stage !== "waiting" && wish.stage !== "sending")
          )
            return refuse("effect-forbidden");
          return endAccess(db, stored, caller.nowMs);
        }
        return decideSend(db, request, stored, { ...context, caller, epoch });
      });
      // Work and source decisions have separate recovery partitions. The
      // settled wish already fences another merge if this second write stalls.
      if (movement) {
        const { partition, at, ...move } = movement;
        const invalidated = await mutate(partition, [], (db) =>
          invalidateBase(db, partition, move, at) ? changed : unchanged,
        );
        if (!invalidated.ok) return invalidated;
      }
      return decision;
    },
  };
}
