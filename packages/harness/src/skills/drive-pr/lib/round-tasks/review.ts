/**
 * A review round's proposal: the replies the procedure drafted in
 * `<outDir>/replies.json` (`reviewReplyArtifactContent`), checked against the
 * threads the order assigned, and one outcome per assigned thread.
 *
 * A reply that resolves its thread is `fixed` when the round committed and
 * `replied` when it did not; a reply that leaves its thread open is
 * `deferred`; a thread with no reply is `needs-human`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import type {
  ArtifactRef,
  ReviewReplyContent,
  ReviewProposedPayload,
  ReviewRespondOrder,
} from "./orders.ts";
import { writeArtifact } from "./workspace.ts";

/** Where a review procedure drafts its replies, inside the order's output directory. */
export const REPLIES_DRAFT = "replies.json";

type Reply = ReviewReplyContent["replies"][number];

/** Whether `v` is one reply of a `review-reply` artifact. */
export function isReply(v: unknown): v is Reply {
  return (
    isRecord(v) &&
    typeof v.threadId === "string" &&
    Number.isSafeInteger(v.threadRevision) &&
    typeof v.body === "string" &&
    v.body.length >= 1 &&
    v.body.length <= 16384 &&
    (v.resolve === undefined || typeof v.resolve === "boolean")
  );
}

function readDraft(outDir: string): Reply[] | { refusal: string } {
  const path = join(outDir, REPLIES_DRAFT);
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { refusal: `${REPLIES_DRAFT} is not JSON` };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.replies))
    return { refusal: `${REPLIES_DRAFT} has no replies list` };
  if (!parsed.replies.every(isReply))
    return { refusal: `${REPLIES_DRAFT} holds an ill-formed reply` };
  return parsed.replies;
}

export function reviewProposal(
  order: ReviewRespondOrder,
  outDir: string,
  committed: boolean,
):
  | {
      artifact: ArtifactRef | null;
      outcomes: ReviewProposedPayload["threadOutcomes"];
    }
  | { refusal: string } {
  const draft = readDraft(outDir);
  if (!Array.isArray(draft)) return draft;
  const assigned = new Map(
    order.payload.threads.map((t) => [t.threadId, t.threadRevision]),
  );
  const stray = draft.find(
    (r) => assigned.get(r.threadId) !== r.threadRevision,
  );
  if (stray !== undefined)
    return {
      refusal: `a reply names thread ${stray.threadId} at a revision the order did not assign`,
    };
  const byThread = new Map(draft.map((r) => [r.threadId, r]));
  if (byThread.size !== draft.length)
    return { refusal: `${REPLIES_DRAFT} holds duplicate thread replies` };
  const outcomes = order.payload.threads.map((t) => {
    const reply = byThread.get(t.threadId);
    const disposition =
      reply === undefined
        ? ("needs-human" as const)
        : reply.resolve === true
          ? committed
            ? ("fixed" as const)
            : ("replied" as const)
          : ("deferred" as const);
    return { ...t, disposition };
  });
  const content: ReviewReplyContent = { replies: draft };
  const artifact =
    draft.length === 0
      ? null
      : writeArtifact(
          outDir,
          order.payload.execution.outputDir,
          "review-reply",
          "review-reply",
          "review-reply.json",
          `${JSON.stringify(content)}\n`,
        );
  return { artifact, outcomes };
}
