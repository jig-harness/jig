/** Narrow, deterministic decisions for the cutover contract cases. */
import { isRecord } from "../../../lib/record.ts";
import { hostRoutes } from "./cutover-host.ts";
import { intakeRoutes } from "./cutover-intake.ts";
import { recoveryRoutes } from "./cutover-recovery.ts";
import { streamRoutes } from "./cutover-stream.ts";
import { identityRoutes } from "./cutover-identity.ts";
import type { Fault } from "./cases.ts";
import type { Effect, Observation } from "./judge.ts";
import type { Invocation } from "./stand-in.ts";

export type Row = Record<string, unknown>;
export type Decision = (ctx: Context) => Observation;
const record = (value: unknown): Row => (isRecord(value) ? value : {});

export class Context {
  readonly p: Row;
  readonly inv: Invocation;
  readonly faults: ReadonlySet<Fault>;

  constructor(inv: Invocation, faults: ReadonlySet<Fault>) {
    this.inv = inv;
    this.faults = faults;
    this.p = record(record(inv.body).payload);
  }

  get now() {
    return this.inv.clockMs;
  }
  get caller() {
    return this.inv.caller;
  }

  rows(table: string): Row[] {
    return Object.values(this.inv.state[table] ?? {}).filter(isRecord);
  }

  row(table: string, key: unknown): Row {
    return record(this.inv.state[table]?.[String(key)]);
  }

  put(table: string, key: unknown, value: Row): void {
    this.inv.state[table] ??= {};
    this.inv.state[table][String(key)] = value;
  }

  scoped(set: unknown, item: unknown): boolean {
    return (
      this.faults.has("grant") || (Array.isArray(set) && set.includes(item))
    );
  }

  count(value: number): number | string {
    return this.faults.has("field-type") ? String(value) : value;
  }

  reply(
    kind: string,
    payload: Row,
    status = 200,
    effects: Effect[] = [],
    echo = true,
  ): Observation {
    const id = record(this.inv.body).id;
    return {
      status,
      reply: {
        kind,
        v: 1,
        id: `rep-${String(id)}`,
        ...(echo && typeof id === "string" ? { replyTo: id } : {}),
        payload,
      },
      effects,
      state: this.inv.state,
    };
  }

  refuse(status: number, code: string, effects: Effect[] = []): Observation {
    return this.reply("error", { code, reason: code }, status, effects);
  }

  get viewer() {
    return this.row("viewers", this.caller.viewerId);
  }
  get host() {
    return this.row("hosts", this.caller.hostId);
  }

  grant(principal: Row): Row {
    return {
      grantRevision: principal.grantRevision,
      grantExpiresAtMs: principal.grantExpiresAtMs,
      serverTimeMs: this.count(this.now),
    };
  }

  page(items: Row[], watermark: number): Row {
    return {
      items,
      page: {
        limit: this.p.limit ?? 50,
        nextCursor: null,
        hasMore: false,
        watermarkRevision: watermark,
        totalEstimate: items.length,
      },
    };
  }
}

function log(entry: string, workId: unknown): Effect {
  return { kind: "recovery-log.append", entry, workId: String(workId) };
}

function feed(ctx: Context): Observation {
  const events = ctx.rows("feed").filter((event) => {
    const payload = record(event.payload);
    return (
      ctx.scoped(ctx.host.repos, payload.repo) &&
      (event.kind !== "duty.offered" || servesDuty(ctx, payload))
    );
  });
  const cursor = events.length
    ? `feed-${String(record(events.at(-1)?.payload).streamSeq)}`
    : null;
  return ctx.reply("host.batch", { cursor, ...ctx.grant(ctx.host), events });
}

function servesDuty(ctx: Context, payload: Row): boolean {
  const owner = ctx.row("ownerLeases", payload.repo);
  return (
    ctx.scoped([true], ctx.host.ownerEligible) &&
    ctx.scoped([owner.hostId], ctx.caller.hostId) &&
    ctx.scoped([owner.incarnation], ctx.caller.incarnation) &&
    ctx.scoped([owner.ownerGeneration], payload.ownerGeneration) &&
    Number(owner.leaseExpiresAtMs) > ctx.now &&
    Number(payload.offerExpiresAtMs) > ctx.now
  );
}

function renew(ctx: Context): Observation {
  const effects: Effect[] = [];
  const leases = Array.isArray(ctx.p.leases) ? ctx.p.leases : [];
  const results = leases
    .filter(isRecord)
    .map(({ leaseId, workId, attempt }) => {
      const lease = ctx.row("leases", leaseId);
      if (
        lease.hostId !== ctx.caller.hostId ||
        lease.incarnation !== ctx.caller.incarnation ||
        lease.attempt !== attempt ||
        lease.workId !== workId
      )
        return { leaseId, status: "lease-lost" };
      const stopReason = ctx.row("work", workId).stopReason;
      if (typeof stopReason === "string")
        return { leaseId, status: "work-stopped", stopReason };
      if (Number(lease.expiresAtMs) + 60_000 < ctx.now)
        return { leaseId, status: "lease-expired" };
      const expiresAtMs = ctx.now + 300_000;
      ctx.put("leases", leaseId, { ...lease, expiresAtMs });
      effects.push(log("lease-renewed", workId));
      return {
        leaseId,
        status: "renewed",
        leaseExpiresAtMs: ctx.count(expiresAtMs),
      };
    });
  return ctx.reply(
    "lease.renewed",
    { serverTimeMs: ctx.count(ctx.now), results },
    200,
    effects,
  );
}

function releaseLease(ctx: Context): Observation {
  const { leaseId, workId, attempt } = ctx.p;
  const lease = ctx.row("leases", leaseId);
  if (
    lease.hostId !== ctx.caller.hostId ||
    lease.incarnation !== ctx.caller.incarnation ||
    lease.workId !== workId ||
    lease.attempt !== attempt
  )
    return ctx.refuse(403, "outside-scope");
  const releasedAtMs = lease.releasedAtMs ?? ctx.now;
  const exclusivityStillHeld = ctx
    .rows("reservations")
    .some(
      (r) =>
        r.workId === workId &&
        r.attempt === attempt &&
        ["possibly-started", "running", "possibly-sent", "escalated"].includes(
          String(r.state),
        ),
    );
  ctx.put("leases", leaseId, { ...lease, releasedAtMs });
  const effects =
    lease.releasedAtMs === undefined ? [log("lease-released", workId)] : [];
  return ctx.reply(
    "lease.released",
    {
      leaseId,
      releasedAtMs: ctx.count(Number(releasedAtMs)),
      exclusivityStillHeld,
    },
    200,
    effects,
  );
}

function reserve(ctx: Context): Observation {
  const { workId, attempt, expectedEvidenceRevision, idempotencyKey } = ctx.p;
  const currentEvidenceRevision = ctx.row("work", workId).evidenceRevision;
  const current = expectedEvidenceRevision === currentEvidenceRevision;
  const effects =
    current || ctx.faults.has("transaction")
      ? [log("effect-reserved", workId)]
      : [];
  if (effects.length)
    ctx.put("provisionalReservations", idempotencyKey, {
      workId,
      attempt,
      effectDigest: ctx.p.effectDigest,
    });
  if (!current)
    return ctx.reply(
      "effect.refused",
      {
        workId,
        attempt,
        expectedEvidenceRevision,
        currentEvidenceRevision,
        code: "stale-revision",
      },
      409,
      effects,
    );
  return ctx.refuse(500, "internal-defect", effects);
}

function reconcile(ctx: Context): Observation {
  const { reservationId, invocationId } = ctx.p;
  const effect = ctx.row("reservations", reservationId);
  if (effect.invocationId !== invocationId) return ctx.refuse(404, "not-found");
  const proof = record(ctx.p.appliedProof);
  const proven =
    proof.kind === "git-push-applied" &&
    proof.observedCommitSha === record(effect.target).expectedNewHeadSha;
  const effects =
    proven || ctx.faults.has("transaction")
      ? [log("effect-reconciled", effect.workId)]
      : [];
  if (effects.length)
    ctx.put("reservations", reservationId, {
      ...effect,
      state: "confirmed-applied",
    });
  if (!proven) return ctx.refuse(409, "reconciliation-proof-invalid", effects);
  return ctx.reply(
    "effect.reconciled",
    {
      reservationId,
      invocationId,
      state: "confirmed-applied",
      exclusivityReleased: true,
      recordedAtMs: ctx.now,
    },
    200,
    effects,
  );
}

function result(ctx: Context): Observation {
  const { leaseId, workId, attempt, idempotencyKey, resultKind } = ctx.p;
  const lease = ctx.row("leases", leaseId);
  if (!ctx.scoped([lease.hostId], ctx.caller.hostId))
    return ctx.refuse(403, "outside-scope");
  const attemptClosed = resultKind === "terminal";
  ctx.put("results", idempotencyKey, { ...ctx.p });
  return ctx.reply(
    "work.result.recorded",
    { workId, attempt, resultKind, attemptClosed, recordedAtMs: ctx.now },
    200,
    [log("work-result", workId)],
  );
}

function recorded(ctx: Context, request: Row): Observation {
  return ctx.reply("request.recorded", {
    requestId: request.requestId,
    requestRevision: request.requestRevision,
    state: "recorded",
    recordedAtMs: request.recordedAtMs,
    ...ctx.grant(ctx.viewer),
  });
}

function requestChange(ctx: Context, verb: "stop" | "release"): Observation {
  const { workId, idempotencyKey } = ctx.p;
  const work = ctx.row("work", workId);
  if (!ctx.scoped(ctx.viewer.operate, work.repo))
    return ctx.refuse(403, "outside-scope");
  const humanRequired =
    verb === "stop"
      ? ctx.p.scope !== "attempt"
      : typeof work.stopReason === "string";
  if (humanRequired && !ctx.scoped(["human"], ctx.caller.principalKind))
    return ctx.refuse(403, "outside-scope");
  const request = {
    requestId: `request-${String(idempotencyKey)}`,
    requestRevision: 1,
    recordedAtMs: ctx.now,
    request: ctx.p,
  };
  ctx.put("work", workId, {
    ...work,
    stopReason: verb === "stop" ? ctx.p.reason : null,
  });
  ctx.put("requests", idempotencyKey, request);
  return { ...recorded(ctx, request), effects: [log(`work-${verb}`, workId)] };
}

function publicationViewer(ctx: Context): boolean {
  return (
    ctx.scoped(["browser"], ctx.caller.via) &&
    ctx.caller.principalKind === "human"
  );
}

function publicationDecide(ctx: Context): Observation {
  if (!publicationViewer(ctx)) return ctx.refuse(403, "outside-scope");
  const work = ctx.row("work", ctx.p.workId);
  if (!ctx.scoped(ctx.viewer.operate, work.repo))
    return ctx.refuse(404, "not-found");
  const preview = record(work.preview);
  if (work.attempt !== ctx.p.attempt || preview.digest !== ctx.p.digest)
    return ctx.refuse(409, "stale-revision");
  const request = {
    requestId: `decision-${String(ctx.p.idempotencyKey)}`,
    requestRevision: 1,
    recordedAtMs: ctx.now,
  };
  return recorded(ctx, request);
}

function publicationShow(ctx: Context): Observation {
  if (!publicationViewer(ctx)) return ctx.refuse(403, "outside-scope");
  const work = ctx.row("work", ctx.p.workId);
  if (!ctx.scoped(ctx.viewer.read, work.repo))
    return ctx.refuse(404, "not-found");
  return ctx.reply("work.publication.status", {
    ...ctx.grant(ctx.viewer),
    preview: work.preview,
    attempt: work.attempt,
    canApprove: true,
    canWithdraw: false,
  });
}

function workDispatch(ctx: Context): Observation {
  if (!publicationViewer(ctx)) return ctx.refuse(403, "outside-scope");
  const work = ctx.row("work", ctx.p.workId);
  if (!ctx.scoped(ctx.viewer.operate, work.repo))
    return ctx.refuse(404, "not-found");
  if (work.evidenceRevision !== ctx.p.expectedEvidenceRevision)
    return ctx.refuse(409, "stale-revision");
  return recorded(ctx, {
    requestId: `dispatch-${String(ctx.p.idempotencyKey)}`,
    requestRevision: 1,
    recordedAtMs: ctx.now,
  });
}

function workAnswer(ctx: Context): Observation {
  if (!publicationViewer(ctx)) return ctx.refuse(403, "outside-scope");
  const work = ctx.row("work", ctx.p.workId);
  if (!ctx.scoped(ctx.viewer.operate, work.repo))
    return ctx.refuse(404, "not-found");
  const current =
    work.occurrenceId === ctx.p.expectedOccurrenceId &&
    work.questionDigest === ctx.p.questionDigest;
  if (!current && !ctx.faults.has("transaction"))
    return ctx.refuse(409, "stale-revision");
  return recorded(ctx, {
    requestId: `answer-${String(ctx.p.idempotencyKey)}`,
    requestRevision: 1,
    recordedAtMs: ctx.now,
  });
}

function workList(ctx: Context): Observation {
  const hostIds = record(ctx.p.filter).hostIds;
  const selected = (row: Row) =>
    !Array.isArray(hostIds) ||
    (hostIds.includes(row.hostId) && ctx.scoped(ctx.viewer.fleet, row.hostId));
  const rows = ctx
    .rows("work")
    .filter((row) => ctx.scoped(ctx.viewer.read, row.repo) && selected(row));
  const items = rows.map((row) => record(row.view));
  const watermark = Math.max(
    0,
    ...rows.map((row) => Number(row.evidenceRevision)),
  );
  return ctx.reply("work.list", {
    ...ctx.grant(ctx.viewer),
    scopeDigest: ctx.viewer.scopeDigest,
    ...ctx.page(items, watermark),
  });
}

function workShow(ctx: Context): Observation {
  const work = ctx.row("work", ctx.p.workId);
  if (work.repo === undefined || !ctx.scoped(ctx.viewer.read, work.repo))
    return ctx.refuse(404, "not-found");
  return ctx.reply("work.show", {
    row: work.view,
    activeAttempt: null,
    ...ctx.grant(ctx.viewer),
    scopeDigest: ctx.viewer.scopeDigest,
  });
}

function retry(ctx: Context): Observation {
  const prior = ctx.row("requests", ctx.p.idempotencyKey);
  if (!ctx.faults.has("refusal") && prior.viewerId === ctx.caller.viewerId) {
    if (JSON.stringify(prior.request) !== JSON.stringify(ctx.p))
      return ctx.refuse(409, "key-reused");
    return recorded(ctx, prior);
  }
  if (
    ctx.row("work", ctx.p.workId).evidenceRevision !==
    ctx.p.expectedEvidenceRevision
  )
    return ctx.refuse(409, "stale-revision");
  return ctx.refuse(409, "budget-exhausted");
}

function requestShow(ctx: Context): Observation {
  const request = ctx
    .rows("requests")
    .find((row) => row.requestId === ctx.p.requestId);
  if (!request || !ctx.scoped(ctx.viewer.read, request.repo))
    return ctx.refuse(404, "not-found");
  const {
    requestId,
    requestRevision,
    verb,
    targetId,
    state,
    recordedAtMs,
    updatedAtMs,
  } = request;
  return ctx.reply("request.status", {
    requestId,
    requestRevision,
    verb,
    targetId,
    state,
    recordedAtMs,
    updatedAtMs,
    ...ctx.grant(ctx.viewer),
  });
}

function capacity(ctx: Context): Observation {
  const items = ctx
    .rows("fleet")
    .filter((row) => ctx.scoped(ctx.viewer.fleet, row.hostId));
  return ctx.reply("host.capacity", {
    ...ctx.page(items, 0),
    ...ctx.grant(ctx.viewer),
    scopeDigest: ctx.viewer.scopeDigest,
  });
}

function webhook(ctx: Context, source: "github" | "linear"): Observation {
  if (!ctx.scoped([true], ctx.caller.signatureVerified))
    return ctx.refuse(401, "unauthorized");
  const body = record(JSON.parse(String(ctx.inv.body)));
  if (
    source === "linear" &&
    !ctx.faults.has("grant") &&
    Math.abs(Number(body.webhookTimestamp) - ctx.now) > 300_000
  )
    return ctx.refuse(401, "unauthorized");
  return {
    status: source === "linear" ? 200 : 202,
    reply: undefined,
    state: ctx.inv.state,
    effects: [],
  };
}

const routes: Record<string, Decision> = {
  ...identityRoutes,
  ...hostRoutes,
  ...intakeRoutes,
  ...recoveryRoutes,
  ...streamRoutes,
  "POST /webhooks/github": (ctx) => webhook(ctx, "github"),
  "POST /webhooks/linear": (ctx) => webhook(ctx, "linear"),
  "POST /feed/requests/retry": retry,
  "POST /feed/requests/show": requestShow,
  "POST /feed/fleet/hosts": capacity,
  "POST /v1/feed": feed,
  "POST /v1/lease/renew": renew,
  "POST /v1/lease/release": releaseLease,
  "POST /v1/effect/reserve": reserve,
  "POST /v1/effect/reconcile": reconcile,
  "POST /v1/work/result": result,
  "POST /feed/requests/stop": (ctx) => requestChange(ctx, "stop"),
  "POST /feed/requests/release": (ctx) => requestChange(ctx, "release"),
  "POST /feed/work/list": workList,
  "POST /feed/work/show": workShow,
  "POST /feed/work/publication/decide": publicationDecide,
  "POST /feed/work/publication/show": publicationShow,
  "POST /feed/work/dispatch": workDispatch,
  "POST /feed/work/answer": workAnswer,
};

export function cutoverHandlers(
  faults: ReadonlySet<Fault>,
): Record<string, (inv: Invocation) => Observation> {
  return Object.fromEntries(
    Object.entries(routes).map(([route, decide]) => [
      route,
      (inv: Invocation) =>
        decide(
          new Context({ ...inv, state: structuredClone(inv.state) }, faults),
        ),
    ]),
  );
}
