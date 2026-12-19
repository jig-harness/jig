/**
 * The level-1 publisher: what a round task proposed, made real with the
 * person's own credentials. A patch is published by pushing the workspace's
 * head, guarded by the order's head; a review round's replies are posted, and
 * the threads they settle resolved. The patch artifact's digest is checked
 * against the workspace first, so what is pushed is what was proposed, and a
 * mailbox `hold-push` (or a mailbox whose hold state does not read) is
 * checked immediately before the push and refuses it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { swallow } from "../../../../../shared/errors.ts";
import { isRecord } from "../../../../../shared/guards.ts";
import { isReply } from "../round-tasks/review.ts";
import type {
  ArtifactRef,
  ReviewReplyContent,
  RoundOrder,
  RoundReply,
} from "../round-tasks/orders.ts";
import { diffSince, sha256Digest } from "../round-tasks/workspace.ts";
import type { ForgeWrite, ForgeWriter } from "./forge.ts";

type Proposed = Exclude<RoundReply, { kind: "worker.refused" }>;

/** What publication needs besides the forge: where the round ran, and the mailbox's push hold. */
export interface PublishContext {
  workspace: string;
  outputRoot: string;
  /** Whether a push is held right now; an unknown hold state is held. */
  pushHeld(): { blocked: boolean; reason: string };
}

type ArtifactRead =
  | { kind: "absent" }
  | { kind: "bad"; why: string }
  | { kind: "read"; bytes: string };

function artifactBytes(
  outputRoot: string,
  artifacts: ArtifactRef[],
  kind: ArtifactRef["kind"],
): ArtifactRead {
  const ref = artifacts.find((a) => a.kind === kind);
  if (ref === undefined) return { kind: "absent" };
  let bytes: string;
  try {
    bytes = readFileSync(join(outputRoot, ref.relativePath), "utf8");
  } catch (error) {
    swallow(error, `the ${kind} artifact does not read`);
    return { kind: "bad", why: `the ${kind} artifact does not read` };
  }
  return sha256Digest(bytes) === ref.digest
    ? { kind: "read", bytes }
    : { kind: "bad", why: `the ${kind} artifact's digest does not match` };
}

async function pushPatch(
  reply: Proposed,
  order: RoundOrder,
  ctx: PublishContext,
  forge: ForgeWriter,
): Promise<ForgeWrite> {
  const patch = artifactBytes(ctx.outputRoot, reply.payload.artifacts, "patch");
  if (patch.kind !== "read")
    return {
      ok: false,
      reason:
        patch.kind === "bad" ? patch.why : "the patch artifact is missing",
    };
  const now = await diffSince(ctx.workspace, order.payload.headSha);
  if (sha256Digest(now) !== sha256Digest(patch.bytes))
    return {
      ok: false,
      reason: "the workspace no longer holds the proposed patch",
    };
  const branch =
    "branch" in order.payload ? order.payload.branch : await branchOf(order);
  const held = ctx.pushHeld();
  if (held.blocked) return { ok: false, reason: held.reason };
  return forge.push(ctx.workspace, branch, order.payload.headSha);
}

/** A review order names no branch; the snapshot the loop staged does. */
async function branchOf(order: RoundOrder): Promise<string> {
  const snap: unknown = JSON.parse(
    readFileSync(order.payload.snapshot.snapshotRef, "utf8"),
  );
  return isRecord(snap) &&
    isRecord(snap.pr) &&
    typeof snap.pr.branch === "string"
    ? snap.pr.branch
    : "";
}

function repliesOf(raw: string): ReviewReplyContent["replies"] | null {
  const parsed: unknown = JSON.parse(raw);
  return isRecord(parsed) &&
    Array.isArray(parsed.replies) &&
    parsed.replies.every(isReply)
    ? parsed.replies
    : null;
}

async function postReplies(
  reply: Proposed,
  outputRoot: string,
  forge: ForgeWriter,
): Promise<ForgeWrite> {
  const raw = artifactBytes(
    outputRoot,
    reply.payload.artifacts,
    "review-reply",
  );
  if (raw.kind === "absent") return { ok: true };
  if (raw.kind === "bad") return { ok: false, reason: raw.why };
  const replies = repliesOf(raw.bytes);
  if (replies === null)
    return { ok: false, reason: "the review-reply artifact holds no replies" };
  for (const r of replies) {
    const posted = await forge.replyToThread(r.threadId, r.body);
    if (!posted.ok) return posted;
    if (r.resolve === true) {
      const resolved = await forge.resolveThread(r.threadId);
      if (!resolved.ok) return resolved;
    }
  }
  return { ok: true };
}

/** Publish one proposal. */
export async function publish(
  reply: Proposed,
  order: RoundOrder,
  ctx: PublishContext,
  forge: ForgeWriter,
): Promise<ForgeWrite> {
  if (reply.payload.artifacts.some((a) => a.kind === "patch")) {
    const pushed = await pushPatch(reply, order, ctx, forge);
    if (!pushed.ok) return pushed;
  }
  return reply.kind === "review.proposed"
    ? postReplies(reply, ctx.outputRoot, forge)
    : { ok: true };
}
