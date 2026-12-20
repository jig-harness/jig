// Scope: what the `dispatch` command and the evaluator share when they offer a
// GitHub issue: its identity as work, the hosts it can go to, the terms of the
// offer, and the one turn that keeps the two from undoing each other.
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import {
  type GithubReader,
  type GithubRepository,
  issueTarget,
  type SourceRefresher,
  type SourceScope,
} from "../intake/index.ts";
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import {
  type ExclusiveTarget,
  type OfferTerms,
  trackerPartition,
} from "../storage/index.ts";
import { canonicalJson } from "../storage/records.ts";

/** The governed access to the configured GitHub repositories. */
export interface IssueSource {
  readonly forgeId: string;
  readonly repositories: readonly GithubRepository[];
  readonly scope: SourceScope;
  readonly refresher: Pick<SourceRefresher, "refresh" | "refreshUnmoved">;
  readonly reader: Pick<GithubReader, "base" | "knownBase">;
  /** An open issue with this label is offered without a command. */
  readonly pickupLabel?: string | undefined;
}

/** The label a person puts on an issue that nothing may start. */
export { HOLD_LABEL } from "../storage/retry.ts";
/** An offer waits this long for the host, which asks at least every 30 s. */
export const OFFER_MS = 600_000;

/** The repository as an offer and a grant name it. */
export const repoName = ({ owner, name }: GithubRepository) =>
  `${owner}/${name}`.toLowerCase();

export const repositorySubject = (
  { forgeId }: Pick<IssueSource, "forgeId">,
  { ownerId, repositoryId }: GithubRepository,
): SourceSubject => ({
  kind: "repository",
  forgeId,
  ownerId,
  repoId: repositoryId,
});

/** One issue as the Hub's work. */
export function issueWork(
  forgeId: string,
  repositoryId: string,
  number: string,
) {
  const partition = trackerPartition(forgeId);
  const item = issueTarget(repositoryId, number);
  const exclusive: ExclusiveTarget = {
    kind: "tracker-assignment",
    sourceInstanceId: forgeId,
    workspaceId: repositoryId,
    itemId: number,
  };
  return {
    source: { partition, target: item },
    work: {
      workId: `issue:${forgeId}:${repositoryId}:${number}`,
      target: canonicalJson([partition, item]),
      targets: [exclusive],
      publishTo: { sourceInstanceId: forgeId, repositoryId },
    },
  };
}

/** The enrolled hosts whose grant has not ended. */
export const grantedHosts = (
  enrollments: readonly StoredEnrollment[],
  nowMs: number,
) =>
  enrollments.filter(
    ({ role, status, grantExpiresAtMs }) =>
      role === "dispatcher" && status === "active" && grantExpiresAtMs > nowMs,
  );

/** The offer of one issue to one host, resting on the read at `watermark`. */
export function pickupTerms(
  { source, work }: ReturnType<typeof issueWork>,
  { hostId, boot, grantRevision }: StoredEnrollment,
  offer: {
    readonly offerId: string;
    readonly watermark: number;
    readonly repo: string;
    readonly number: string;
    readonly baseSha: string;
    readonly baseBranch: string;
  },
): OfferTerms {
  const { offerId, watermark, repo, number, baseSha, baseBranch } = offer;
  return {
    ...work,
    offerId,
    evidenceRevision: watermark,
    inputs: [{ ...source, watermark }],
    hostId,
    boot,
    grantRevision,
    repo,
    actionKind: "pickup",
    offered: { targetKind: "pickup", itemId: number, baseSha, baseBranch },
    lifetimeMs: OFFER_MS,
  };
}

export type InTurn = <Result>(run: () => Promise<Result>) => Promise<Result>;

/** One caller at a time, in the order they came. */
export function takeTurns(): InTurn {
  let last: Promise<unknown> = Promise.resolve();
  return (run) => {
    const turn = last.then(run);
    last = turn.catch(() => undefined);
    return turn;
  };
}
