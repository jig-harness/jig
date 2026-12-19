/**
 * The level-1 publisher: what a round task proposed, made real with the
 * person's own credentials. A patch is published by pushing the workspace's
 * head, guarded by the order's head; a review round's replies are posted, and
 * the threads they settle resolved. The patch artifact's digest is checked
 * against the workspace first, so what is pushed is what was proposed.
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

function artifactBytes(
  outputRoot: string,
  artifacts: ArtifactRef[],
  kind: ArtifactRef["kind"],
): string | null {
  const ref = artifacts.find((a) => a.kind === kind);
  if (ref === undefined) return null;
  let bytes: string;
  try {
    bytes = readFileSync(join(outputRoot, ref.relativePath), "utf8");
  } catch (error) {
    swallow(error, `the ${kind} artifact does not read`);
    return null;
  }
  return sha256Digest(bytes) === ref.digest ? bytes : null;
}

async function pushPatch(
  reply: Proposed,
  order: RoundOrder,
  opts: { workspace: string; outputRoot: string },
  forge: ForgeWriter,
): Promise<ForgeWrite> {
  const patch = artifactBytes(
    opts.outputRoot,
    reply.payload.artifacts,
    "patch",
  );
  if (patch === null)
    return { ok: false, reason: "the patch artifact is missing or altered" };
  const now = await diffSince(opts.workspace, order.payload.headSha);
  if (now === null || sha256Digest(now) !== sha256Digest(patch))
    return {
      ok: false,
      reason: "the workspace no longer holds the proposed patch",
    };
  const branch =
    "branch" in order.payload ? order.payload.branch : await branchOf(order);
  return forge.push(opts.workspace, branch, order.payload.headSha);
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
  if (raw === null) return { ok: true };
  const replies = repliesOf(raw);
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
  opts: { workspace: string; outputRoot: string },
  forge: ForgeWriter,
): Promise<ForgeWrite> {
  if (reply.payload.artifacts.some((a) => a.kind === "patch")) {
    const pushed = await pushPatch(reply, order, opts, forge);
    if (!pushed.ok) return pushed;
  }
  return reply.kind === "review.proposed"
    ? postReplies(reply, opts.outputRoot, forge)
    : { ok: true };
}
