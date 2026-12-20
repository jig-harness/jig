import type {
  PublisherMergeReply,
  PublisherMergeRequest,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import {
  changed,
  type Decision,
  type Queries,
  refuse,
  unchanged,
} from "./connection.ts";
import {
  canSendWish,
  type MergeDecisionScope,
  type MergeRepository,
  mergePulls,
} from "./merge-pulls.ts";
import {
  availablePublisher,
  proofOf,
  publisherReady,
  recordPublisherProof,
} from "./merge-publisher-proof.ts";
import {
  currentMergeWish,
  readMergeWishRow,
  type StoredMergeWish,
  wishByRequest,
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
  readonly epoch: number;
  readonly random: () => string;
}

const idle = { ...unchanged, payload: { step: "idle" } } as const;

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
    grant.forgeLogin !== record.wish.askedBy ||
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

function liveEvidence(
  db: Queries,
  record: StoredMergeWish,
  context: Context,
  access: ViewerAccess,
) {
  const { repositories, epoch, caller } = context;
  const scope: MergeDecisionScope = {
    access,
    repositories,
    epoch,
    nowMs: caller.nowMs,
    computer: true,
    readiness: ({ repoId }, nowMs, activeEpoch, tx) => ({
      identityReady: availablePublisher(repoId, nowMs, activeEpoch, tx),
    }),
    isolatedHost: (host, nowMs, activeEpoch, tx) =>
      proofOf(tx, host, nowMs, activeEpoch) !== undefined,
  };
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

function candidates(db: Queries, repositories: readonly string[]) {
  return db.all<{ body: string }>(sql`SELECT body FROM merge_wish WHERE p='work'
    AND json_extract(body,'$.repoId') IN (SELECT value FROM json_each(${canonicalJson(repositories)}))
    AND json_extract(body,'$.wish.stage') IN ('waiting','sending','verifying','needs-person')
    ORDER BY CASE json_extract(body,'$.wish.stage') WHEN 'verifying' THEN 0 ELSE 1 END,
      CASE json_extract(body,'$.wish.mode') WHEN 'when-ready' THEN 1 ELSE 0 END,
      json_extract(body,'$.wish.askedAtMs'), pull_id`);
}

function flightIn(
  db: Queries,
  record: StoredMergeWish,
  nowMs: number,
  epoch: number,
) {
  return candidates(db, [record.repoId]).some((row) => {
    const other = readMergeWishRow(row);
    if (!other || other.pullId === record.pullId) return false;
    const { stage } = currentMergeWish(other, epoch, nowMs);
    return (
      stage === "verifying" ||
      stage === "needs-person" ||
      (stage === "sending" && (other.send?.until ?? 0) > nowMs)
    );
  });
}

function poll(
  db: Queries,
  request: Extract<Request, { step: "poll" }>,
  context: Context,
): Result {
  const { caller, epoch } = context;
  const { nowMs } = caller;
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
  const available = allowed.filter((repo) => repo !== request.skipRepository);
  for (const row of candidates(db, available)) {
    const record = readMergeWishRow(row);
    const offer = record && offerWish(db, record, context, enabled);
    if (offer) return recorded ? { ...offer, changed: true } : offer;
  }
  return recorded ? { ...idle, changed: true } : idle;
}

function offerWish(
  db: Queries,
  record: StoredMergeWish,
  context: Context,
  enabled: boolean,
): Offered | undefined {
  const { caller, epoch, repositories } = context;
  const { hostId, nowMs } = caller;
  const target = wireTarget(record, repositories);
  if (!target) return undefined;
  const { stage } = currentMergeWish(record, epoch, nowMs);
  if (stage === "verifying" && record.send?.hostId === hostId)
    return {
      ...unchanged,
      payload: { step: "verify", reservation: record.send.reservation, target },
    };
  if (stage !== "waiting" && stage !== "sending") return undefined;
  const access = requester(db, record, nowMs);
  if (!access) return endAccess(db, record, nowMs);
  if (
    enabled &&
    !flightIn(db, record, nowMs, epoch) &&
    liveEvidence(db, record, context, access)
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
  const { nowMs, hostId } = caller;
  const proof = proofOf(db, caller, nowMs, epoch);
  const target = wireTarget(stored, context.repositories);
  if (!proof?.repositories.includes(stored.repoId) || !target)
    return refuse("effect-forbidden");
  const { stage } = currentMergeWish(stored, epoch, nowMs);
  if (stage === "verifying" || stage === "merged" || stage === "needs-person")
    return refuse("already-consumed");
  if (stage !== "waiting" && stage !== "sending")
    return refuse("effect-forbidden");
  const access = requester(db, stored, nowMs);
  if (!access) return endAccess(db, stored, nowMs);
  if (!publisherReady(db, proof, nowMs)) return refuse("effect-forbidden");
  const evidence = liveEvidence(db, stored, context, access);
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
  const send = {
    hostId,
    revision: evidence.revision,
    reservation: context.random(),
    evidence: request.evidence,
    until: nowMs + 30_000,
    tries: stored.send?.tries ?? 0,
    identity: proof.identity,
  };
  writeMergeWish(db, {
    ...stored,
    send,
    wish: { ...stored.wish, stage: "sending" },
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
  if (
    !send ||
    send.hostId !== caller.hostId ||
    send.reservation !== request.reservation
  )
    return refuse("not-found");
  if (wish.stage !== "verifying")
    return { ...unchanged, payload: { step: "settled" } };
  const time = { settledAtMs: caller.nowMs };
  const { outcome } = request;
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
      const tries = outcome.kind === "not-sent" ? send.tries - 1 : send.tries;
      const retry =
        wish.mode === "when-ready" &&
        tries < 3 &&
        stored.epoch === epoch &&
        wish.endsAtMs > caller.nowMs;
      writeMergeWish(db, {
        ...stored,
        send: { ...send, tries },
        wish: retry
          ? { ...wish, stage: "waiting" }
          : {
              ...wish,
              ...time,
              stage: "ended",
              endReason:
                outcome.kind === "not-sent" ? "check-blocked" : "forge-refused",
            },
      });
      break;
    }
  }
  return { ...changed, payload: { step: "settled" } };
}

export function mergePublisherOperations(
  mutate: RecoveryMutation,
  epoch: number,
  now: () => number,
) {
  return {
    publisherMerge(request: Request, context: Omit<Context, "epoch">) {
      return mutate("work", ["directory"], (db): Result => {
        const caller = decidedNow(context.caller, now);
        if (!checkedGenerationAndGrant(db, caller))
          return refuse("grant-stale");
        if (request.step === "poll")
          return poll(db, request, { ...context, caller, epoch });
        const stored = wishByRequest(db, request.requestId);
        if (!stored || !caller.repositories.includes(stored.repoId))
          return refuse("not-found");
        if (request.step === "settle")
          return settle(db, stored, request, caller, epoch);
        if (quarantined(db, caller.nowMs)) return refuse("quarantine-active");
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
    },
  };
}
