/**
 * A review round's proposal: the replies the procedure drafted in
 * `<outDir>/replies.json` (`reviewReplyArtifactContent`), checked against the
 * threads the order assigned, and one outcome per assigned thread.
 *
 * A reply with `rejected: true` becomes `rejected` (with non-blank reply text,
 * never together with a fix commit claimed for that thread); otherwise a reply
 * that resolves its thread is `fixed` when the round committed and `replied`
 * when it did not, a reply that leaves its thread open is `deferred`, and a
 * thread with no reply is `needs-human`. Forge resolution does not change for
 * `rejected`: `review-reply.json` keeps the same `resolve` flag without the
 * draft-only `rejected` key.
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
type DraftReply = Reply & { rejected?: boolean };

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

function isDraftReply(v: unknown): v is DraftReply {
  if (!isRecord(v)) return false;
  const { rejected } = v;
  return (
    isReply(v) &&
    (rejected === undefined || typeof rejected === "boolean") &&
    (rejected !== true || v.body.trim().length >= 1)
  );
}

function readDraft(outDir: string): DraftReply[] | { refusal: string } {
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
  if (!parsed.replies.every(isDraftReply))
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
  const hasFixed = draft.some((r) => r.resolve === true && r.rejected !== true);
  const conflicting = draft.find(
    (r) => r.rejected === true && committed && r.resolve === true && !hasFixed,
  );
  if (conflicting !== undefined)
    return {
      refusal: `thread ${conflicting.threadId} cannot be rejected while claiming a fix commit`,
    };
  const outcomes = order.payload.threads.map((t) => {
    const reply = byThread.get(t.threadId);
    const disposition =
      reply === undefined
        ? ("needs-human" as const)
        : reply.rejected === true
          ? ("rejected" as const)
          : reply.resolve === true
            ? committed
              ? ("fixed" as const)
              : ("replied" as const)
            : ("deferred" as const);
    return { ...t, disposition };
  });
  const content: ReviewReplyContent = {
    replies: draft.map(({ threadId, threadRevision, body, resolve }) => ({
      threadId,
      threadRevision,
      body,
      ...(resolve === undefined ? {} : { resolve }),
    })),
  };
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
