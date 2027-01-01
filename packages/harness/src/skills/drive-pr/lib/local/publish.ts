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
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { openingOutcome } from "../../../../shared/drive/outcome.ts";
import { isDeclineOutcome } from "../state/severe-decline-model.ts";
import { needsRuling } from "../state/decline-ruling.ts";
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import { isReply } from "../round-tasks/review.ts";
import type {
  ArtifactRef,
  ReviewProposedReply,
  ReviewReplyContent,
  RoundOrder,
  RoundReply,
} from "../round-tasks/orders.ts";
import { diffSince, headOf, sha256Digest } from "../round-tasks/workspace.ts";
import type { Forge, ForgeWrite, Publication, ReviewThread } from "./forge.ts";

type Proposed = Exclude<RoundReply, { kind: "worker.refused" }>;

/** What publication needs besides the forge: where the round ran, and the mailbox's push hold. */
export interface PublishContext {
  workspace: string;
  outputRoot: string;
  /** Whether a push is held right now; an unknown hold state is held. */
  checkOwnership(): Promise<ForgeWrite>;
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
  forge: Forge,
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
  const fresh = await forge.read(order.payload.prNumber);
  if (!fresh.ok) return fresh;
  if (
    fresh.view.state !== "OPEN" ||
    fresh.view.headSha !== order.payload.headSha
  )
    return { ok: false, reason: "the pull request changed before push" };
  const ownership = await ctx.checkOwnership();
  if (!ownership.ok) return ownership;
  const currentHold = ctx.pushHeld();
  if (currentHold.blocked) return { ok: false, reason: currentHold.reason };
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

type Reply = ReviewReplyContent["replies"][number];
type ThreadRead =
  | { ok: true; thread: ReviewThread }
  | { ok: false; reason: string };

async function readThread(
  forge: Forge,
  pr: number,
  head: string,
  threadId: string,
): Promise<ThreadRead> {
  const fresh = await forge.read(pr);
  if (!fresh.ok) return fresh;
  const { view } = fresh;
  if (view.state !== "OPEN" || view.headSha !== head)
    return {
      ok: false,
      reason: "the pull request changed before thread publication",
    };
  const thread = view.threads.find((t) => t.threadId === threadId);
  return thread === undefined
    ? { ok: false, reason: `thread ${threadId} is no longer open` }
    : { ok: true, thread };
}

function onlyOurReply(
  before: ReviewThread,
  after: ReviewThread,
  body: string,
): boolean {
  return (
    after.threadRevision === before.threadRevision + 1 &&
    after.comments.at(-1)?.body === body.slice(0, 8192) &&
    JSON.stringify(after.comments.slice(0, -1)) ===
      JSON.stringify(before.comments)
  );
}

interface ReplyPublication {
  forge: Forge;
  ctx: PublishContext;
  pr: number;
  head: string;
}

async function resolveReply(
  publication: ReplyPublication,
  r: Reply,
  before: ReviewThread,
): Promise<ForgeWrite> {
  const { forge, ctx, pr, head } = publication;
  const after = await readThread(forge, pr, head, r.threadId);
  if (!after.ok) return after;
  if (!onlyOurReply(before, after.thread, r.body))
    return {
      ok: false,
      reason: `thread ${r.threadId} changed before resolution`,
    };
  const ownership = await ctx.checkOwnership();
  return ownership.ok ? forge.resolveThread(r.threadId) : ownership;
}

function unruledSevereReply(
  body: string,
  rejected: boolean,
  thread: ReviewThread,
): boolean {
  return (
    (rejected || isDeclineOutcome(openingOutcome(body))) &&
    (thread.comments.length === 0 ||
      thread.comments.some(
        (c) => c.severity === undefined || needsRuling(c.severity),
      ))
  );
}

async function postReply(
  publication: ReplyPublication,
  r: Reply,
  rejected: boolean,
): Promise<Publication> {
  const { forge, ctx, pr, head } = publication;
  const before = await readThread(forge, pr, head, r.threadId);
  if (!before.ok) return before;
  if (before.thread.threadRevision !== r.threadRevision)
    return { ok: false, reason: `thread ${r.threadId} changed before reply` };
  // No one has ruled, so nothing may close it. A reply that leaves the thread
  // open only informs the person who decides.
  if (r.resolve === true && unruledSevereReply(r.body, rejected, before.thread))
    return { ok: true, held: [r.threadId] };
  const ownership = await ctx.checkOwnership();
  if (!ownership.ok) return ownership;
  const posted = await forge.replyToThread(r.threadId, r.body);
  const done =
    posted.ok && r.resolve === true
      ? await resolveReply(publication, r, before.thread)
      : posted;
  return done.ok ? { ok: true, held: [] } : done;
}

async function postReplies(
  reply: ReviewProposedReply,
  publication: ReplyPublication,
): Promise<Publication> {
  const raw = artifactBytes(
    publication.ctx.outputRoot,
    reply.payload.artifacts,
    "review-reply",
  );
  if (raw.kind === "absent") return { ok: true, held: [] };
  if (raw.kind === "bad") return { ok: false, reason: raw.why };
  const replies = repliesOf(raw.bytes);
  if (replies === null)
    return { ok: false, reason: "the review-reply artifact holds no replies" };
  const rejected = new Set(
    reply.payload.threadOutcomes.flatMap((t) =>
      t.disposition === "rejected" ? [t.threadId] : [],
    ),
  );
  const held: string[] = [];
  for (const r of replies) {
    const posted = await postReply(publication, r, rejected.has(r.threadId));
    if (!posted.ok) return posted;
    held.push(...posted.held);
  }
  return { ok: true, held };
}

/** Publish one proposal. */
export async function publish(
  reply: Proposed,
  order: RoundOrder,
  ctx: PublishContext,
  forge: Forge,
): Promise<Publication> {
  const hasPatch = reply.payload.artifacts.some((a) => a.kind === "patch");
  const head = hasPatch ? await headOf(ctx.workspace) : order.payload.headSha;
  if (head === null) return { ok: false, reason: "cannot read proposed head" };
  if (hasPatch) {
    const pushed = await pushPatch(reply, order, ctx, forge);
    if (!pushed.ok) return pushed;
  }
  return reply.kind === "review.proposed"
    ? postReplies(reply, { forge, ctx, pr: order.payload.prNumber, head })
    : { ok: true, held: [] };
}
