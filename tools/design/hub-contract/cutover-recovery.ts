/** Effect lookups and recovery decisions at the signed host boundary. */
import type { Context, Decision, Row } from "./cutover-subject.ts";

function belongs(ctx: Context, effect: Row): boolean {
  return (
    typeof effect.hostId === "string" &&
    ctx.scoped([effect.hostId], ctx.caller.hostId)
  );
}

function status(ctx: Context) {
  const effect =
    ctx.p.reservationId === undefined
      ? (ctx
          .rows("reservations")
          .find((row) => row.idempotencyKey === ctx.p.idempotencyKey) ?? {})
      : ctx.row("reservations", ctx.p.reservationId);
  if (!belongs(ctx, effect)) return ctx.refuse(404, "not-found");
  const {
    reservationId,
    invocationId,
    workId,
    attempt,
    effectKind,
    state,
    exclusivityHeld,
  } = effect;
  return ctx.reply("effect.status", {
    reservationId,
    ...(invocationId === undefined ? {} : { invocationId }),
    workId,
    attempt,
    effectKind,
    state,
    exclusivityHeld,
    serverTimeMs: ctx.now,
  });
}

function abandon(ctx: Context) {
  const { reservationId } = ctx.p;
  const effect = ctx.row("reservations", reservationId);
  if (!belongs(ctx, effect)) return ctx.refuse(404, "not-found");
  const consumed = effect.invocationId !== undefined;
  const abandonedAtMs = effect.abandonedAtMs ?? ctx.now;
  if (!consumed || ctx.faults.has("transaction"))
    ctx.put("reservations", reservationId, {
      ...effect,
      state: "abandoned",
      exclusivityHeld: false,
      abandonedAtMs,
    });
  if (consumed) return ctx.refuse(409, "already-consumed");
  return ctx.reply("effect.abandoned", { reservationId, abandonedAtMs });
}

function escalate(ctx: Context) {
  const { reservationId, invocationId } = ctx.p;
  const effect = ctx.row("reservations", reservationId);
  if (!belongs(ctx, effect) || effect.invocationId !== invocationId)
    return ctx.refuse(404, "not-found");
  const inboxItemId = `escalation-${String(reservationId)}`;
  const exclusivityHeld = !ctx.faults.has("exclusivity");
  ctx.put("reservations", reservationId, {
    ...effect,
    state: "escalated",
    exclusivityHeld,
  });
  ctx.put("viewerInbox", reservationId, {
    inboxId: inboxItemId,
    workId: effect.workId,
    repoId: effect.repoId,
    category: "escalated-effect",
    summary: "An effect requires operator resolution",
    createdAtMs: ctx.now,
  });
  return ctx.reply(
    "effect.escalated",
    {
      reservationId,
      invocationId,
      inboxItemId,
      exclusivityHeld,
      recordedAtMs: ctx.now,
    },
    200,
    [
      {
        kind: "recovery-log.append",
        entry: "effect-escalated",
        workId: String(effect.workId),
      },
    ],
  );
}

export const recoveryRoutes: Readonly<Record<string, Decision>> = {
  "POST /v1/effect/status": status,
  "POST /v1/effect/abandon": abandon,
  "POST /v1/effect/escalate": escalate,
};
