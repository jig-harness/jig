// Scope: the offer of one follow-up to one host, decided from the stored facts
// inside the decision that records it.
import { issueSourceKind } from "@jig/protocol/source-kind";
import { sql } from "drizzle-orm/sql";
import {
  changed,
  type ClaimKeyConfig,
  type Decision,
  first,
  type Queries,
  readQuery,
  refuse,
  storedInteger,
} from "./connection.ts";
import {
  failedReadDue,
  FOLLOWUP_ARMS,
  followupOfAttempt,
  followupState,
} from "./followup.ts";
import { announce } from "./offers.ts";
import {
  managedNumbers,
  managedPulls,
  openedPullsIn,
  openingBase,
} from "./publication.ts";
import { takeoverOf } from "./pull-takeover.ts";
import {
  decidePullOffer,
  type PullOfferTerms,
  isPullOffered,
  recordPullOffer,
} from "./pull-offer.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { type HeldSources, sourceId, sourceIds } from "./source-bindings.ts";
import { sourceItemOf } from "./work-id.ts";

interface FollowupTerms extends PullOfferTerms {
  /** The configured GitHub pickup label, which the close must leave alone. */
  readonly pickupLabel?: string | undefined;
}

function followupIssueTarget(
  issue: string,
  takenOver: boolean,
  pickupLabel?: string,
) {
  const isGitHubIssue = issueSourceKind(issue) === "github";
  return {
    ...(takenOver || !isGitHubIssue ? { issueWorkId: issue } : {}),
    ...(isGitHubIssue ? { clearStateLabels: true as const } : {}),
    ...(isGitHubIssue && pickupLabel ? { pickupLabel } : {}),
    ...(takenOver ? { takenOver: true as const } : {}),
  };
}

function decide(
  tx: Queries,
  terms: FollowupTerms,
  nowMs: number,
  held: HeldSources,
  namesSource?: boolean,
): Decision {
  const { workId, offerId, grantRevision } = terms;
  const state = followupState(tx, workId, nowMs);
  const ref = sourceItemOf(workId);
  if (state?.kind !== "due" || !ref) return refuse("stale-evidence");
  if (isPullOffered(tx, workId, nowMs)) return refuse("already-offered");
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
  const stored = recordPullOffer(
    tx,
    terms,
    nowMs,
    ref,
    target,
    { followup },
    namesSource,
  );
  if (!stored.ok) return stored;
  const { evidenceRevision, evaluation, expiresAtMs } = stored;
  const baseBranch = openingBase(tx, ref);
  const isTaken = takeoverOf(tx, ref) !== undefined;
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
      ...followupIssueTarget(issue, isTaken, terms.pickupLabel),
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

export function followupOfferOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  held: HeldSources,
  { sourceInstanceClaimKeys: namesSource }: ClaimKeyConfig = {},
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

    /** The merged pull requests of a repository whose follow-up can be offered,
     * also after the merge or its issue is read again. */
    followupsToOffer(forgeId: string, repositoryId: string): readonly string[] {
      return readQuery(() => {
        const nowMs = now();
        let opened: ReturnType<typeof openedPullsIn> | undefined;
        const openings = (workId: string) => {
          opened ??= openedPullsIn(read, forgeId, repositoryId);
          return opened.get(workId)?.pulls ?? [];
        };
        return read
          .all<{ number: string }>(managedNumbers(forgeId, repositoryId))
          .map(({ number }) => `pull:${forgeId}:${repositoryId}:${number}`)
          .filter((workId) => {
            const state = followupState(read, workId, nowMs, {
              openings: () => openings(workId),
              dueOnly: true,
            })?.kind;
            const isWanted =
              state === "due" ||
              (state === "held" && failedReadDue(read, workId, nowMs));
            return isWanted && !isPullOffered(read, workId, nowMs);
          });
      });
    },

    /** Offer the follow-up of a merged pull request, if it is due now. */
    offerFollowup(terms: FollowupTerms) {
      return decidePullOffer(mutate, now, terms, (tx, nowMs) =>
        decide(tx, terms, nowMs, held, namesSource),
      );
    },
  };
}
