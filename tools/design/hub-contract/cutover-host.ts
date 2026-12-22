/** Scope, checkpoint and recovery decisions at the signed host boundary. */
import type { Context, Decision, Row } from "./cutover-subject.ts";

function ack(ctx: Context) {
  const { hostId, incarnation } = ctx.caller;
  const cursor = ctx.row("hostCursors", ctx.p.cursor);
  if (
    cursor.hostId !== hostId ||
    cursor.incarnation !== incarnation ||
    cursor.streamSeq !== ctx.p.streamSeq
  )
    return ctx.refuse(400, "invalid-cursor");
  const prior = Number(ctx.row("checkpoints", hostId).streamSeq ?? 0);
  const position = Number(cursor.streamSeq);
  const ackedStreamSeq = ctx.faults.has("cursor")
    ? position
    : Math.max(prior, position);
  if (ackedStreamSeq !== prior)
    ctx.put("checkpoints", hostId, { streamSeq: ackedStreamSeq });
  return ctx.reply("host.acked", { ackedStreamSeq, serverTimeMs: ctx.now });
}

function status(ctx: Context) {
  const { hostId } = ctx.caller;
  const prior = ctx.row("hostSamples", hostId);
  const stale = Number(ctx.p.hostSampleSeq) < Number(prior.hostSampleSeq ?? 0);
  if (!stale || ctx.faults.has("transaction"))
    ctx.put("hostSamples", hostId, ctx.p);
  if (stale) return ctx.refuse(409, "stale-revision");
  return ctx.reply("host.status.recorded", {
    acceptedSampleSeq: ctx.p.hostSampleSeq,
    serverTimeMs: ctx.now,
  });
}

function worldRead(ctx: Context) {
  const world = ctx.row("world", ctx.p.workId);
  if (!world.repo) return ctx.refuse(404, "not-found");
  if (!ctx.scoped(ctx.host.repos, world.repo))
    return ctx.refuse(403, "outside-scope");
  const { repo, evidenceRevision, snapshotDigest } = world;
  const includes = Array.isArray(ctx.p.include) ? ctx.p.include : [];
  const content = Object.fromEntries(
    Object.entries(world).filter(([field]) => includes.includes(field)),
  );
  return ctx.reply("world.snapshot", {
    ...content,
    workId: ctx.p.workId,
    repo,
    evidenceRevision,
    snapshotDigest,
    serverTimeMs: ctx.now,
  });
}

function ownerAcquire(ctx: Context) {
  const { repo } = ctx.p;
  if (!ctx.scoped([true], ctx.host.ownerEligible))
    return ctx.refuse(403, "owner-ineligible");
  if (!ctx.scoped(ctx.host.repos, repo))
    return ctx.refuse(403, "outside-scope");
  const current = ctx.row("ownerLeases", repo);
  if (Number(current.leaseExpiresAtMs ?? 0) + 60_000 > ctx.now)
    return ctx.refuse(409, "exclusivity-held");
  const lease = {
    repo,
    ownerLeaseId: "a2".repeat(16),
    ownerGeneration: Number(current.ownerGeneration ?? 0) + 1,
    leaseExpiresAtMs: ctx.now + 300_000,
    drainMarginMs: 60_000,
  };
  ctx.put("ownerLeases", repo, {
    ...lease,
    hostId: ctx.caller.hostId,
    incarnation: ctx.caller.incarnation,
  });
  return ctx.reply("owner.lease.granted", { ...lease, serverTimeMs: ctx.now });
}

function gc(ctx: Context) {
  const { repo } = ctx.p;
  if (!ctx.scoped(ctx.host.repos, repo))
    return ctx.refuse(403, "outside-scope");
  const candidates = ctx
    .rows("gcCandidates")
    .filter((r) => r.repo === repo && ctx.scoped([r.hostId], ctx.caller.hostId))
    .slice(0, Number(ctx.p.maxItems))
    .map(({ workId, branch, safeToPruneAfterAtMs }) => ({
      workId,
      branch,
      safeToPruneAfterAtMs,
    }));
  return ctx.reply("gc.candidates", {
    repo,
    candidates,
    serverTimeMs: ctx.now,
  });
}

function resync(ctx: Context) {
  const cursor = ctx.row("resyncPages", ctx.p.pageCursor);
  if (ctx.p.pageCursor !== undefined) {
    if (cursor.hostId !== ctx.caller.hostId)
      return ctx.refuse(400, "cursor-invalid");
    if (!ctx.scoped([ctx.host.grantRevision], cursor.grantRevision))
      return ctx.refuse(403, "grant-changed");
  }
  const { page } = ctx.page([], 0);
  return ctx.reply("host.resync", {
    ...ctx.grant(ctx.host),
    complete: true,
    page,
    completionCursor: "resync-complete",
    activeOffers: [],
    stoppedTargets: [],
  });
}

function ownRows(ctx: Context, table: string) {
  return ctx
    .rows(table)
    .filter(
      (r) =>
        ctx.scoped([r.hostId], ctx.caller.hostId) &&
        (ctx.p.includePriorIncarnations === true ||
          r.incarnation === ctx.caller.incarnation),
    )
    .map(({ hostId: _host, ...entry }) => entry);
}

function held(ctx: Context) {
  const activeLeases = ownRows(ctx, "activeLeases");
  const ownerLeases = ownRows(ctx, "heldOwnerLeases");
  const pendingReservations = ownRows(ctx, "pendingReservations");
  const uncertainEffects = ownRows(ctx, "uncertainEffects");
  const { page } = ctx.page(
    [
      ...activeLeases,
      ...ownerLeases,
      ...pendingReservations,
      ...uncertainEffects,
    ],
    0,
  );
  return ctx.reply("host.held-state", {
    hostId: ctx.caller.hostId,
    activeIncarnation: ctx.caller.incarnation,
    serverTimeMs: ctx.now,
    complete: true,
    page,
    activeLeases,
    ownerLeases,
    pendingReservations,
    uncertainEffects,
  });
}

function canDecline(ctx: Context, offer: Row): boolean {
  return (
    offer.workId === ctx.p.workId &&
    ctx.scoped([offer.hostId], ctx.caller.hostId) &&
    ctx.scoped([offer.incarnation], ctx.caller.incarnation)
  );
}

function decline(ctx: Context) {
  const { offerId, workId } = ctx.p;
  const offer = ctx.row("offers", offerId);
  if (!canDecline(ctx, offer)) return ctx.refuse(404, "not-found");
  const live = offer.state === "live";
  if (live) ctx.put("offers", offerId, { ...offer, state: "declined" });
  return ctx.reply(
    "work.declined",
    { offerId, recordedAtMs: ctx.now },
    200,
    live
      ? [
          {
            kind: "recovery-log.append",
            entry: "offer-declined",
            workId: String(workId),
          },
        ]
      : [],
  );
}

export const hostRoutes: Readonly<Record<string, Decision>> = {
  "POST /v1/ack": ack,
  "POST /v1/status": status,
  "POST /v1/read": worldRead,
  "POST /v1/owner/acquire": ownerAcquire,
  "POST /v1/gc/candidates": gc,
  "POST /v1/resync": resync,
  "POST /v1/held-state": held,
  "POST /v1/work/decline": decline,
};
