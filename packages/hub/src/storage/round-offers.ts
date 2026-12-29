// Scope: the offer of one repair round to one host, decided from the stored
// facts inside the decision that records it, and the read of a round under way.
import { sql } from "drizzle-orm/sql";
import {
  changed,
  type Decision,
  first,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import {
  openRoundCandidates,
  roundOfAttempt,
  roundState,
  type RunningRound,
} from "./drive-rounds.ts";
import { stageOfRound } from "./host-stages.ts";
import { announce } from "./offers.ts";
import { takeoverOf } from "./pull-takeover.ts";
import {
  decidePullOffer,
  type PullOfferTerms,
  isPullOffered,
  recordPullOffer,
} from "./pull-offer.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { type HeldSources, sourceIds } from "./source-bindings.ts";

function decide(
  tx: Queries,
  terms: PullOfferTerms,
  nowMs: number,
  held: HeldSources,
): Decision {
  const { workId, offerId, grantRevision } = terms;
  const state = roundState(tx, workId, nowMs);
  if (state?.decision.kind !== "round") return refuse("stale-evidence");
  if (isPullOffered(tx, workId, nowMs)) return refuse("already-offered");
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
  const stored = recordPullOffer(tx, terms, nowMs, state.ref, target, {
    round,
  });
  if (!stored.ok) return stored;
  const { evidenceRevision, evaluation, expiresAtMs } = stored;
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
    ...(terms.allowedProviders
      ? { allowedProviders: terms.allowedProviders }
      : {}),
    evidenceRevision,
    evaluationGeneration: evaluation,
    grantRevision,
    offerExpiresAtMs: expiresAtMs,
  });
  return changed;
}

export function roundOfferOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  held: HeldSources,
) {
  const nextRoundOf = (workId: string) =>
    readQuery(() => {
      const d = roundState(
        read,
        workId,
        safeInteger(now(), "Hub clock"),
      )?.decision;
      return d?.kind === "round" ? d.round : undefined;
    });
  return {
    /** The pull requests of a repository whose next round can be offered. */
    roundsToOffer(forgeId: string, repositoryId: string): readonly string[] {
      return readQuery(() => {
        const nowMs = now();
        return [...openRoundCandidates(read, forgeId, repositoryId)]
          .sort(([one], [other]) => (one < other ? -1 : one > other ? 1 : 0))
          .flatMap(([workId, openings]) =>
            roundState(read, workId, nowMs, { openings })?.decision.kind ===
              "round" && !isPullOffered(read, workId, nowMs)
              ? [workId]
              : [],
          );
      });
    },

    /** The stage of the next round of a pull request, when one is due. */
    roundStage(workId: string): "review" | "repair" | undefined {
      const next = nextRoundOf(workId);
      return next && stageOfRound(next.task);
    },

    /** Whether the next round requires pre-launch conflict checking on the host. */
    roundNeedsPrecheck: (workId: string): boolean =>
      nextRoundOf(workId)?.comparedBaseSha !== undefined,

    /** Offer the next round of a pull request, if there is one now. */
    offerRound(terms: PullOfferTerms) {
      return decidePullOffer(mutate, now, terms, (tx, nowMs) =>
        decide(tx, terms, nowMs, held),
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
