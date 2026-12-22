// Scope: the offer of one repair round to one host, decided from the stored
// facts inside the decision that records it, and the read of a round under way.
import { sql } from "drizzle-orm/sql";
import {
  type Decision,
  first,
  identifier,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import {
  roundOfAttempt,
  roundState,
  type RunningRound,
} from "./drive-rounds.ts";
import {
  announce,
  claimable,
  nextEvaluation,
  type PendingOffer,
} from "./offers.ts";
import { managedNumbers } from "./publication.ts";
import { takeoverOf } from "./pull-takeover.ts";
import {
  canonicalJson,
  type CheckedHost,
  hostGrantMatches,
  quarantined,
} from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { type HeldSources, sourceIds } from "./source-bindings.ts";
import { latestWatermark } from "./source-reads.ts";
import { targetKey, insertOffer, offerBody } from "./work.ts";
import { sourceItemOf } from "./work-id.ts";

export interface RoundTerms extends Omit<CheckedHost, "nowMs"> {
  readonly workId: string;
  readonly offerId: string;
  readonly lifetimeMs: number;
}

/** An offer that a host can still claim answers the same round already. */
const isOffered = (tx: Queries, workId: string, nowMs: number) =>
  tx
    .all<PendingOffer>(
      sql`SELECT work_id,host_id,boot,grant_rev,payload FROM offer
        WHERE p='work' AND work_id=${workId} AND status='pending' AND expires_ms>${nowMs}`,
    )
    .some((offer) => claimable(tx, offer, nowMs));

function decide(
  tx: Queries,
  terms: RoundTerms,
  nowMs: number,
  held: HeldSources,
): Decision {
  const { workId, offerId, hostId, boot, grantRevision } = terms;
  if (quarantined(tx, nowMs)) return refuse("quarantine-active");
  if (!hostGrantMatches(tx, "work", { ...terms, nowMs }))
    return refuse("grant-unavailable");
  const state = roundState(tx, workId, nowMs);
  if (state?.decision.kind !== "round") return refuse("stale-evidence");
  if (isOffered(tx, workId, nowMs)) return refuse("already-offered");
  const { partition, item } = state.ref;
  const { round } = state.decision;
  const { repo, prNumber, branch, headSha, baseSha, baseBranch, checks, task } =
    round;
  const [, sourceInstanceId = "", repositoryId = ""] = workId.split(":");
  const target = {
    kind: "branch",
    sourceInstanceId,
    repositoryId,
    ref: `refs/heads/${branch}`,
  } as const;
  if (held(tx, sourceIds([target]))) return refuse("recovery-paused");
  const { kind, id } = targetKey(target);
  if (
    first(
      tx,
      sql`SELECT 1 FROM exclusive_target WHERE p='work' AND resource_kind=${kind} AND resource_id=${id}`,
    )
  )
    return refuse("already-claimed");
  const source = { partition, target: item };
  const evidenceRevision = latestWatermark(tx, source);
  const inputs = [{ ...source, watermark: evidenceRevision }];
  const evaluation = nextEvaluation(tx, { workId }) ?? 1;
  const expiresAtMs = nowMs + terms.lifetimeMs;
  const stored = insertOffer(
    tx,
    {
      workId,
      target: canonicalJson([partition, item]),
      targets: [target],
      inputs,
      evidenceRevision,
      evaluation,
      remaining: 1,
      offerId,
      hostId,
      boot,
      grantRevision,
      expiresAtMs,
    },
    canonicalJson(offerBody({ targets: [target], inputs, round })),
  );
  if (!stored.ok) return stored;
  // Each round is one attempt, and the number of rounds is bounded above.
  tx.run(
    sql`UPDATE work_order SET remaining=1 WHERE p='work' AND work_id=${workId}`,
  );
  announce(tx, terms, {
    offerId,
    workId,
    repo,
    actionKind: task,
    target: {
      targetKind: "pr-branch",
      prNumber,
      branch,
      headSha,
      baseSha,
      ...(baseBranch === undefined ? {} : { baseBranch }),
      ...(task === "ci.repair" ? { failedCheckCount: checks.length } : {}),
      ...(takeoverOf(tx, state.ref) ? { takenOver: true } : {}),
    },
    evidenceRevision,
    evaluationGeneration: evaluation,
    grantRevision,
    offerExpiresAtMs: expiresAtMs,
  });
  return stored;
}

export function roundOfferOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  held: HeldSources,
) {
  return {
    /** The pull requests of a repository whose next round can be offered. */
    roundsToOffer(forgeId: string, repositoryId: string): readonly string[] {
      return readQuery(() => {
        const nowMs = now();
        return read
          .all<{ number: string }>(managedNumbers(forgeId, repositoryId))
          .map(({ number }) => `pull:${forgeId}:${repositoryId}:${number}`)
          .filter(
            (workId) =>
              roundState(read, workId, nowMs)?.decision.kind === "round" &&
              !isOffered(read, workId, nowMs),
          );
      });
    },

    /** The stage of the next round of a pull request, when one is due. */
    roundStage(workId: string): "review" | "repair" | undefined {
      return readQuery(() => {
        const decision = roundState(
          read,
          workId,
          safeInteger(now(), "Hub clock"),
        )?.decision;
        if (decision?.kind !== "round") return undefined;
        return decision.round.task === "review.respond" ? "review" : "repair";
      });
    },

    /** Offer the next round of a pull request, if there is one now. */
    offerRound(terms: RoundTerms) {
      const { workId, offerId, hostId, boot } = terms;
      [workId, offerId, hostId, boot].forEach(identifier);
      const partition = sourceItemOf(workId)?.partition;
      if (!partition) return Promise.resolve(refuse("not-found"));
      return mutate("work", ["directory", partition], (tx) =>
        decide(tx, terms, safeInteger(now(), "Hub clock"), held),
      );
    },

    /** The round that a host carries out under an open attempt of its own. */
    runningRound(workId: string, hostId: string): RunningRound | undefined {
      return readQuery(() => {
        const open = first<{ attempt_no: bigint; evidence_rev: bigint }>(
          read,
          sql`SELECT a.attempt_no,w.evidence_rev FROM attempt AS a
            JOIN work_order AS w ON w.p=a.p AND w.work_id=a.work_id
            WHERE a.p='work' AND a.work_id=${workId} AND a.host_id=${hostId} AND a.terminal IS NULL`,
        );
        const round =
          open && roundOfAttempt(read, workId, Number(open.attempt_no));
        return round && open
          ? {
              round,
              evidenceRevision: storedInteger(
                open.evidence_rev,
                "work_order.evidence_rev",
                1,
              ),
            }
          : undefined;
      });
    },
  };
}
