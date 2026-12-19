// Scope: the files a work order hands over, as their reader checks them: the
// frozen snapshot the dispatcher writes and the structured artifacts a worker
// returns. Each is checked against its own closed schema; a reader of these
// files carries no other message's schema.
import type * as T from "../generated/contract/types.ts";
import { Check as checkFollowupVerdict } from "../generated/contract/validators/worker/followupVerdictArtifactContent.js";
import { Check as checkPrDraft } from "../generated/contract/validators/worker/prDraftArtifactContent.js";
import { Check as checkReviewReply } from "../generated/contract/validators/worker/reviewReplyArtifactContent.js";
import { Check as checkTrackerUpdate } from "../generated/contract/validators/worker/trackerUpdateArtifactContent.js";
import { Check as checkSnapshot } from "../generated/contract/validators/worker/workerSnapshotFile.js";

export type {
  FollowupVerdictArtifactContent,
  ReviewReplyArtifactContent,
  WorkerSnapshotFile,
} from "../generated/contract/types.ts";

export const isWorkerSnapshotFile = (
  value: unknown,
): value is T.WorkerSnapshotFile => checkSnapshot(value) === true;

export const isFollowupVerdict = (
  value: unknown,
): value is T.FollowupVerdictArtifactContent =>
  checkFollowupVerdict(value) === true;

export const isPrDraft = (value: unknown): value is T.PrDraftArtifactContent =>
  checkPrDraft(value) === true;

export const isReviewReply = (
  value: unknown,
): value is T.ReviewReplyArtifactContent => checkReviewReply(value) === true;

export const isTrackerUpdate = (
  value: unknown,
): value is T.TrackerUpdateArtifactContent =>
  checkTrackerUpdate(value) === true;
