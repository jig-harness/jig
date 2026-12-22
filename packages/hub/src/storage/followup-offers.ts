// Scope: the offer of one follow-up to one host, decided from the stored facts
// inside the decision that records it.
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
import { FOLLOWUP_ARMS, followupOfAttempt, followupState } from "./followup.ts";
import {
  announce,
  claimable,
  nextEvaluation,
  type PendingOffer,
} from "./offers.ts";
import { managedNumbers, managedPulls, openingBase } from "./publication.ts";
import { takeoverOf } from "./pull-takeover.ts";
import {
  canonicalJson,
  type CheckedHost,
  hostGrantMatches,
  quarantined,
} from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { type HeldSources, sourceId, sourceIds } from "./source-bindings.ts";
import { latestWatermark } from "./source-reads.ts";
import { insertOffer, offerBody, targetKey } from "./work.ts";
import { sourceItemOf } from "./work-id.ts";

export interface FollowupTerms extends Omit<CheckedHost, "nowMs"> {
  readonly workId: string;
  readonly offerId: string;
  readonly lifetimeMs: number;
  /** The configured GitHub pickup label, which the close must leave alone. */
  readonly pickupLabel?: string | undefined;
}

/** A host can still claim an earlier offer of the same follow-up. */
const isOffered = (tx: Queries, workId: string, nowMs: number) =>
  tx
    .all<PendingOffer>(
      sql`SELECT work_id,host_id,boot,grant_rev,payload FROM offer
        WHERE p='work' AND work_id=${workId} AND status='pending' AND expires_ms>${nowMs}`,
    )
    .some((offer) => claimable(tx, offer, nowMs));

function decide(
  tx: Queries,
  terms: FollowupTerms,
  nowMs: number,
  held: HeldSources,
): Decision {
  const { workId, offerId, hostId, boot, grantRevision } = terms;
  if (quarantined(tx, nowMs)) return refuse("quarantine-active");
  if (!hostGrantMatches(tx, "work", { ...terms, nowMs }))
    return refuse("grant-unavailable");
  const state = followupState(tx, workId, nowMs);
  const ref = sourceItemOf(workId);
  if (state?.kind !== "due" || !ref) return refuse("stale-evidence");
  if (isOffered(tx, workId, nowMs)) return refuse("already-offered");
  const { followup, repo } = state;
  const { prNumber, mergeSha, issue } = followup;
  const [, sourceInstanceId = "", workspaceId = "", itemId = ""] =
    issue.split(":");
  const [, forgeId = "", repositoryId = ""] = workId.split(":");
  // The same target as an attempt on the issue, so the two never overlap.
  const target = {
    kind: "tracker-assignment",
    sourceInstanceId,
    workspaceId,
    itemId,
  } as const;
  if (held(tx, [...sourceIds([target]), sourceId(forgeId, repositoryId)]))
    return refuse("recovery-paused");
  const { kind, id } = targetKey(target);
  if (
    first(
      tx,
      sql`SELECT 1 FROM exclusive_target WHERE p='work' AND resource_kind=${kind} AND resource_id=${id}`,
    )
  )
    return refuse("already-claimed");
  const source = { partition: ref.partition, target: ref.item };
  const evidenceRevision = latestWatermark(tx, source);
  const inputs = [{ ...source, watermark: evidenceRevision }];
  const evaluation = nextEvaluation(tx, { workId }) ?? 1;
  const expiresAtMs = nowMs + terms.lifetimeMs;
  const stored = insertOffer(
    tx,
    {
      workId,
      target: canonicalJson([ref.partition, ref.item]),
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
    canonicalJson(offerBody({ targets: [target], inputs, followup })),
  );
  if (!stored.ok) return stored;
  const baseBranch = openingBase(tx, ref);
  const isTaken = takeoverOf(tx, ref) !== undefined;
  const isGitHubIssue = issue.startsWith("issue:github.com:");
  // An earlier follow-up spent the slot. How many there are is decided above.
  tx.run(
    sql`UPDATE work_order SET remaining=1 WHERE p='work' AND work_id=${workId}`,
  );
  announce(tx, terms, {
    offerId,
    workId,
    repo,
    actionKind: "followup.execute",
    target: {
      targetKind: "followup",
      prNumber,
      mergeSha,
      ...(baseBranch === undefined ? {} : { baseBranch }),
      owedArms: [...FOLLOWUP_ARMS],
      ...(isTaken || !isGitHubIssue ? { issueWorkId: issue } : {}),
      ...(isGitHubIssue && terms.pickupLabel
        ? { pickupLabel: terms.pickupLabel }
        : {}),
      ...(isTaken ? { takenOver: true } : {}),
    },
    evidenceRevision,
    evaluationGeneration: evaluation,
    grantRevision,
    offerExpiresAtMs: expiresAtMs,
  });
  return stored;
}

export function followupOfferOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  held: HeldSources,
) {
  return {
    /** The merge this host is currently authorized to follow up. */
    runningFollowup(workId: string, hostId: string) {
      return readQuery(() => {
        if (!workId.startsWith("pull:")) return undefined;
        const ref = sourceItemOf(workId);
        if (!ref) return undefined;
        const open = first<{ attempt_no: bigint; evidence_rev: bigint }>(
          read,
          sql`SELECT a.attempt_no,w.evidence_rev FROM attempt AS a
            JOIN work_order AS w ON w.p=a.p AND w.work_id=a.work_id
            WHERE a.p='work' AND a.work_id=${workId} AND a.host_id=${hostId}
              AND a.terminal IS NULL AND a.expires_ms>${now()}`,
        );
        if (!open) return undefined;
        const followup = followupOfAttempt(
          read,
          workId,
          Number(open.attempt_no),
        );
        const [opened] = managedPulls(read, ref);
        return (
          followup &&
          opened && {
            ...followup,
            repo: opened.repoId.toLowerCase(),
            evidenceRevision: storedInteger(
              open.evidence_rev,
              "work_order.evidence_rev",
              1,
            ),
          }
        );
      });
    },

    /** The merged pull requests of a repository whose follow-up can be offered. */
    followupsToOffer(forgeId: string, repositoryId: string): readonly string[] {
      return readQuery(() => {
        const nowMs = now();
        return read
          .all<{ number: string }>(managedNumbers(forgeId, repositoryId))
          .map(({ number }) => `pull:${forgeId}:${repositoryId}:${number}`)
          .filter(
            (workId) =>
              followupState(read, workId, nowMs)?.kind === "due" &&
              !isOffered(read, workId, nowMs),
          );
      });
    },

    /** Offer the follow-up of a merged pull request, if it is due now. */
    offerFollowup(terms: FollowupTerms) {
      const { workId, offerId, hostId, boot } = terms;
      [workId, offerId, hostId, boot].forEach(identifier);
      const partition = sourceItemOf(workId)?.partition;
      if (!partition) return Promise.resolve(refuse("not-found"));
      return mutate("work", ["directory", partition], (tx) =>
        decide(tx, terms, safeInteger(now(), "Hub clock"), held),
      );
    },
  };
}
