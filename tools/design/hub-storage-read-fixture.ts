// Scope: governed-read inputs the source storage tests share.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import {
  type CapturedTarget,
  type HubStorage,
  repoPartition,
  type SourceItemView,
  type SourceObservation,
  trackerPartition,
  type TrustedRead,
  type TrustedReadCommit,
} from "../../packages/hub/src/storage/index.ts";
import { accepted } from "./hub-storage-fixture.ts";

export const sha = (digit: string) => digit.repeat(40);
const digest = (digit: string) => `sha256:${digit.repeat(64)}`;

export const pull = {
  partition: repoPartition("forge", "repository"),
  target: '["pull",7]',
};
export const issue = {
  partition: trackerPartition("tracker"),
  target: '["team","item"]',
};

type ForgeRead = Extract<TrustedRead, { kind: "forge" }>;
type TrackerRead = Extract<TrustedRead, { kind: "tracker" }>;
type CiRead = Extract<TrustedRead, { kind: "ci" }>;

export const pullFacts: ForgeRead["observation"] = {
  sourceInstanceId: "forge",
  repo: "owner/repository",
  prNumber: 7,
  observedAtMs: 1_000,
  headSha: sha("a"),
  baseSha: sha("b"),
  mergeableState: "clean",
  unresolvedThreadCount: 0,
  state: "open",
};

export const issueFacts: TrackerRead["observation"] = {
  sourceInstanceId: "tracker",
  namespace: "team",
  itemId: "item",
  observedAtMs: 1_000,
  state: "Todo",
};

export function pullRead(
  facts: Partial<ForgeRead["observation"]> = {},
): ForgeRead {
  return {
    kind: "forge",
    repositoryId: "repository",
    observation: { ...pullFacts, ...facts },
  };
}

export function issueRead(
  facts: Partial<TrackerRead["observation"]> = {},
  verifiedRepositoryId?: string,
): TrackerRead {
  return {
    kind: "tracker",
    observation: { ...issueFacts, ...facts },
    ...(verifiedRepositoryId === undefined ? {} : { verifiedRepositoryId }),
  };
}

export function checkRead(
  checkName: string,
  status: CiRead["observation"]["status"],
  headSha = pullFacts.headSha,
): CiRead {
  return {
    kind: "ci",
    repositoryId: "repository",
    observation: {
      sourceInstanceId: "forge",
      repo: "owner/repository",
      provider: "github-actions",
      runId: `run-${checkName}`,
      runAttempt: 1,
      headSha,
      checkName,
      observedAtMs: 1_000,
      status,
    },
  };
}

/** The commit of one read, bound to a target captured earlier. */
export function readCommit(
  captured: CapturedTarget,
  reads: readonly TrustedRead[],
  rest: Partial<TrustedReadCommit> = {},
): TrustedReadCommit {
  return {
    captured,
    sourceUpdatedAtMs: 900,
    coverage: "complete",
    reads,
    ...rest,
  };
}

/** Capture and commit at once: a read nothing interrupted. */
export function readNow(
  store: HubStorage,
  target: { readonly partition: string; readonly target: string },
  reads: readonly TrustedRead[],
  rest: Partial<TrustedReadCommit> = {},
) {
  expect(
    store.recordTrustedRead(
      readCommit(store.captureSourceTarget(target), reads, rest),
    ),
  ).toEqual(accepted);
}

export function delivery(
  target: { readonly partition: string; readonly target: string },
  authenticatedIdentity: string,
  receivedAtMs = 950,
) {
  return {
    ...target,
    authenticatedIdentity,
    bodyDigest: digest("d"),
    receivedAtMs,
  };
}

export function approvedBy(reviews: readonly string[]) {
  return {
    baseRef: "main",
    forgeDecision: "approved",
    coverage: "complete",
    events: reviews.map((reviewId) => ({
      eventId: `event-${reviewId}`,
      revision: 1,
      occurredAtMs: 900,
      reviewerId: `user-${reviewId}`,
      reviewerKind: "human",
      actorId: `user-${reviewId}`,
      actorKind: "human",
      reviewId,
      action: "approved",
      reviewedHeadSha: pullFacts.headSha,
    })),
  } as const satisfies NonNullable<
    ForgeRead["observation"]["approvalEvidence"]
  >;
}

/** The projected item, which the test expects to exist. */
export function item(
  store: Pick<HubStorage, "sourceItem">,
  { partition, target }: typeof pull,
): SourceItemView {
  const view = store.sourceItem(partition, target);
  assert(view, `expected ${target}`);
  return view;
}

type Tracker = Extract<SourceObservation, { kind: "tracker" }>;
type Forge = Extract<SourceObservation, { kind: "forge" }>;

/** What a connector says of the issue, at its own source revision. */
export function issueHint(
  facts: Partial<Tracker["observation"]>,
  sourceRevision: number,
): SourceObservation {
  return {
    kind: "tracker",
    trust: "connector",
    coverage: "complete",
    observation: { ...issueRead().observation, sourceRevision, ...facts },
  };
}

/** What a connector says of the pull, at its own source revision. */
export function pullHint(
  facts: Partial<Forge["observation"]>,
  sourceRevision: number,
): SourceObservation {
  return {
    kind: "forge",
    trust: "connector",
    coverage: "complete",
    repositoryId: "repository",
    observation: { ...pullRead().observation, sourceRevision, ...facts },
  };
}
