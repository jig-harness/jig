/**
 * The work-order frames of the three round tasks a drive runs, and their
 * replies, as the hub protocol's worker catalog defines them
 * (`design/hub-protocol/catalog-host-and-worker.md`, `OP-WORK-03` conflict
 * repair, `OP-WORK-04` review comments, `OP-WORK-05` CI repair;
 * `design/hub-protocol/schemas/worker.schema.json`).
 *
 * These are local types written to match the catalog's rows. The generated
 * protocol bindings replace them in the first change after those bindings
 * reach this branch. Only the fields a round task reads are typed; the
 * optional scaffolding mounts and connectors are accepted and ignored.
 *
 * Every frame is `{ kind, v: 1, id, payload }`. Orders are proposal-only:
 * a round task never pushes, posts or resolves; its caller publishes.
 */

export const ORDER_KINDS = [
  "conflict.resolve",
  "review.respond",
  "ci.repair",
] as const;
export type OrderKind = (typeof ORDER_KINDS)[number];

/** The reply kind each order kind proposes. */
export const PROPOSED_KIND = {
  "conflict.resolve": "conflict.proposed",
  "review.respond": "review.proposed",
  "ci.repair": "ci.proposed",
} as const satisfies Record<OrderKind, string>;

/** `snapshotDelivery`: the bounded evidence file the caller staged for the order. */
interface SnapshotDelivery {
  mode: "file-ref" | "inline-summary";
  /** `sha256:<64 hex>` of the snapshot file's bytes. */
  snapshotDigest: string;
  evidenceRevision: number;
  /** Where the snapshot file is. */
  snapshotRef: string;
}

/** `executionSpec`: where and how the task runs. */
interface ExecutionSpec {
  /** The checkout the task works in. */
  workspaceRef: string;
  /** The task's writable artifact directory, relative to the caller's output root. */
  outputDir: string;
  procedure: string;
  model: string;
  effort?: "low" | "medium" | "high" | "max";
  deadlineAtMs: number;
}

interface OrderBase {
  workId: string;
  attempt: number;
  authorityGeneration: number;
  repo: string;
  prNumber: number;
  headSha: string;
  snapshot: SnapshotDelivery;
  execution: ExecutionSpec;
  publicationMode: "proposal-only";
}

export interface ConflictResolvePayload extends OrderBase {
  branch: string;
  baseSha: string;
}

export interface ReviewThreadRef {
  threadId: string;
  threadRevision: number;
}

export interface ReviewRespondPayload extends OrderBase {
  threads: ReviewThreadRef[];
  threadsInSnapshot?: boolean;
}

export interface CiRepairPayload extends OrderBase {
  branch: string;
  failedChecks: string[];
}

interface Frame<K extends string, P> {
  kind: K;
  v: 1;
  id: string;
  payload: P;
}

export type ConflictResolveOrder = Frame<
  "conflict.resolve",
  ConflictResolvePayload
>;
export type ReviewRespondOrder = Frame<"review.respond", ReviewRespondPayload>;
export type CiRepairOrder = Frame<"ci.repair", CiRepairPayload>;
export type RoundOrder =
  | ConflictResolveOrder
  | ReviewRespondOrder
  | CiRepairOrder;

/** `artifactRef`: an immutable file the task wrote under its output directory. */
export interface ArtifactRef {
  artifactId: string;
  kind: "patch" | "review-reply" | "evidence";
  relativePath: string;
  digest: string;
  sizeBytes: number;
}

/** `usageMetrics`, with the one breakdown entry a single agent run reports. */
export interface UsageMetrics {
  inputTokens: number;
  outputTokens: number;
  tokenBreakdown: {
    provider: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    startedAtMs: number;
    endedAtMs: number;
  }[];
}

interface ProposedBase {
  workId: string;
  attempt: number;
  evidenceRevision: number;
  artifacts: ArtifactRef[];
  usage: UsageMetrics;
  summary: string;
}

export interface ConflictProposedPayload extends ProposedBase {
  expectedHeadSha: string;
  patchDigest: string;
  checksPassed: boolean;
}

export interface CiProposedPayload extends ProposedBase {
  expectedHeadSha: string;
  patchDigest: string;
  localChecksPassed: boolean;
}

export type ThreadDisposition =
  | "fixed"
  | "replied"
  | "deferred"
  | "needs-human"
  | "rejected";

export interface ReviewProposedPayload extends ProposedBase {
  patchDigest?: string;
  threadOutcomes: (ReviewThreadRef & { disposition: ThreadDisposition })[];
}

/** `reviewReplyArtifactContent`: the replies a review round proposes. */
export interface ReviewReplyContent {
  replies: (ReviewThreadRef & { body: string; resolve?: boolean })[];
}

/** The refusal codes a round task returns, from the protocol's `errorCode` list. */
export type RefusalCode =
  | "stale-revision"
  | "deadline-passed"
  | "digest-mismatch"
  | "effect-forbidden"
  | "proposal-mismatch";

export interface WorkerRefusedPayload {
  workId: string;
  attempt: number;
  code: RefusalCode;
  reason: string;
}

interface Reply<K extends string, P> extends Frame<K, P> {
  replyTo: string;
}

export type ConflictProposedReply = Reply<
  "conflict.proposed",
  ConflictProposedPayload
>;
export type ReviewProposedReply = Reply<
  "review.proposed",
  ReviewProposedPayload
>;
export type CiProposedReply = Reply<"ci.proposed", CiProposedPayload>;
export type WorkerRefusedReply = Reply<"worker.refused", WorkerRefusedPayload>;
export type RoundReply =
  | ConflictProposedReply
  | ReviewProposedReply
  | CiProposedReply
  | WorkerRefusedReply;

/** The worker exit codes of the catalog's exit-code table. */
export const WORKER_EXIT = {
  proposed: 0,
  refused: 1,
  invalidRequest: 2,
  versionIncompatible: 4,
  internalDefect: 11,
} as const;
