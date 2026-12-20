/** Decisions at the viewer stream and detail boundaries. */
import { isRecord } from "../../../lib/record.ts";
import type { Context, Decision } from "./cutover-subject.ts";

function hello(ctx: Context) {
  const instance = ctx.row("instance", "hub");
  const offered = ctx.p.protocolVersions;
  const supported = Array.isArray(instance.protocolVersions)
    ? instance.protocolVersions
    : [1];
  if (
    !ctx.faults.has("protocol") &&
    (!Array.isArray(offered) || !supported.some((v) => offered.includes(v)))
  )
    return ctx.refuse(426, "version-incompatible");
  return ctx.reply("viewer.hello", {
    instanceId: instance.instanceId,
    principalId: ctx.caller.viewerId,
    principalKind: ctx.caller.principalKind,
    fleetScope: ctx.viewer.fleetScope ?? "none",
    capabilities: ctx.viewer.capabilities,
    scopeDigest: ctx.viewer.scopeDigest,
    ...ctx.grant(ctx.viewer),
  });
}

function snapshot(ctx: Context) {
  const selected = (row: Record<string, unknown>) =>
    ctx.scoped(ctx.viewer.read, row.repoId) &&
    (ctx.p.repoFilter === undefined || row.repoId === ctx.p.repoFilter);
  const views = Array.isArray(ctx.p.views) ? ctx.p.views : [];
  const visible = views.includes("work")
    ? ctx.rows("viewerRows").filter(selected)
    : [];
  const inbox = views.includes("inbox")
    ? ctx.rows("viewerInbox").filter(selected)
    : [];
  const { streamSeq } = ctx.row("stream", "viewer");
  const watermark = Math.max(
    0,
    ...visible.map((row) => Number(row.evidenceRevision)),
  );
  const { page } = ctx.page(visible, watermark);
  return ctx.reply("viewer.snapshot", {
    ...ctx.grant(ctx.viewer),
    scopeDigest: ctx.viewer.scopeDigest,
    cursor: `snapshot-${String(ctx.caller.viewerId)}-${String(streamSeq)}`,
    page,
    streamSeq,
    rows: visible,
    inbox,
    health: {
      quarantineActive: false,
      activeHosts: 0,
      degradedSources: [],
      escalatedEffects: 0,
    },
  });
}

function changes(ctx: Context) {
  const cursor = ctx.row("viewerCursors", ctx.p.cursor);
  if (cursor.viewerId !== ctx.caller.viewerId)
    return ctx.refuse(400, "invalid-cursor");
  if (
    cursor.grantRevision !== ctx.viewer.grantRevision ||
    cursor.scopeDigest !== ctx.viewer.scopeDigest
  )
    return ctx.refuse(403, "grant-stale");
  const batch = ctx.row("viewerBatches", ctx.p.batchId);
  const parts = Array.isArray(batch.parts) ? batch.parts : [];
  const partIndex = Number(ctx.p.partIndex);
  const part: unknown = parts[partIndex - 1];
  if (batch.cursor !== ctx.p.cursor || !isRecord(part))
    return ctx.refuse(400, "invalid-cursor");
  return ctx.reply("viewer.batch", {
    ...part,
    cursor:
      partIndex === parts.length || ctx.faults.has("cursor")
        ? batch.nextCursor
        : null,
    batchId: ctx.p.batchId,
    batchPart: partIndex,
    batchTotal: parts.length,
    streamSeq: Number(cursor.streamSeq) + partIndex,
    ...ctx.grant(ctx.viewer),
    scopeDigest: ctx.viewer.scopeDigest,
  });
}

function receipt(ctx: Context) {
  const row = ctx.row("receipts", ctx.p.receiptId);
  if (
    row.workId !== ctx.p.workId ||
    !ctx.scoped(ctx.viewer.read, row.repoId) ||
    !ctx.scoped(ctx.viewer.capabilities, "fleet.read") ||
    !ctx.scoped(ctx.viewer.fleet, row.hostId)
  )
    return ctx.refuse(404, "not-found");
  const { workId, repoId, attempt, outcome, recordedAtMs } = row;
  return ctx.reply("receipt.detail", {
    receiptId: ctx.p.receiptId,
    workId,
    repoId,
    attempt,
    outcome,
    recordedAtMs,
    ...ctx.grant(ctx.viewer),
  });
}

function thread(ctx: Context) {
  const row = ctx.row("threads", ctx.p.threadId);
  if (row.workId !== ctx.p.workId || !ctx.scoped(ctx.viewer.read, row.repoId))
    return ctx.refuse(404, "not-found");
  const { workId, repoId, threadRevision, resolved } = row;
  return ctx.reply("thread.detail", {
    threadId: ctx.p.threadId,
    workId,
    repoId,
    threadRevision,
    resolved,
    ...ctx.grant(ctx.viewer),
  });
}

export const streamRoutes: Readonly<Record<string, Decision>> = {
  "POST /feed/hello": hello,
  "POST /feed/receipt/get": receipt,
  "POST /feed/thread/get": thread,
  "POST /feed/snapshot": snapshot,
  "POST /feed/changes": changes,
};
