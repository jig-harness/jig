/** Intake checks and transitions used by the independent contract subject. */
import { canonical } from "../../../design/hub-storage/replay-delivery.ts";
import { isRecord } from "../../../lib/record.ts";
import type { Context, Decision, Row } from "./cutover-subject.ts";

function covers(
  ctx: Context,
  sourceInstanceId: unknown,
  scope: unknown,
  family: string,
  provider?: unknown,
): boolean {
  return (
    ctx.faults.has("grant") ||
    (ctx.caller.role === "integration" &&
      ctx
        .rows("integrationGrants")
        .some(
          (g) =>
            g.hostId === ctx.caller.hostId &&
            g.sourceInstanceId === sourceInstanceId &&
            g.scope === scope &&
            Array.isArray(g.factFamilies) &&
            g.factFamilies.includes(family) &&
            (provider === undefined || ctx.scoped(g.providers, provider)),
        ))
  );
}

function facts(observation: Row): string {
  const { observedAtMs: _observedAtMs, ...body } = observation;
  return canonical(body);
}

function observe(ctx: Context, family: "tracker" | "forge" | "ci") {
  const observations = Array.isArray(ctx.p.observations)
    ? ctx.p.observations.filter(isRecord)
    : [];
  const scoped = observations.every((o) =>
    covers(ctx, o.sourceInstanceId, o.namespace ?? o.repo, family, o.provider),
  );
  if (!scoped) return ctx.refuse(403, "outside-scope");
  const entries = observations.map((o) => ({
    row: o,
    key: [
      o.sourceInstanceId,
      o.namespace ?? o.repo,
      o.itemId ?? o.prNumber ?? o.runId,
    ].join("/"),
  }));
  const conflict = entries.some(({ row, key }) => {
    const prior = ctx.row("sourceFacts", key);
    return (
      prior.sourceRevision === row.sourceRevision && facts(prior) !== facts(row)
    );
  });
  const changed = entries.filter(
    ({ row, key }) =>
      Number(row.sourceRevision) >
      Number(ctx.row("sourceFacts", key).sourceRevision ?? 0),
  );
  if (conflict && ctx.faults.has("transaction"))
    for (const { key, row } of entries) ctx.put("sourceFacts", key, row);
  if (conflict) return ctx.refuse(409, "stale-revision");
  const assignedEvidenceRevisions = changed.map(({ key, row }) => {
    const evidenceRevision =
      Number(ctx.row("sourceFacts", key).evidenceRevision ?? 0) + 1;
    ctx.put("sourceFacts", key, { ...row, evidenceRevision });
    return {
      subjectId: String(row.itemId ?? row.prNumber ?? row.runId),
      evidenceRevision,
    };
  });
  return ctx.reply("intake.accepted", {
    acceptedCount: changed.length,
    ignoredStaleCount: entries.length - changed.length,
    assignedEvidenceRevisions,
    recordedAtMs: ctx.now,
  });
}

function start(ctx: Context) {
  const { sourceInstanceId, scope, factFamily, idempotencyKey } = ctx.p;
  if (!covers(ctx, sourceInstanceId, scope, String(factFamily)))
    return ctx.refuse(403, "outside-scope");
  const baselineEvidenceRevision = Number(
    ctx.row("sourceRevisions", `${String(sourceInstanceId)}/${String(scope)}`)
      .revision ?? 0,
  );
  const boundary = {
    scanBoundaryId: "a1".repeat(16),
    sourceInstanceId,
    scope,
    factFamily,
    grantRevision: ctx.host.grantRevision,
    baselineEvidenceRevision,
    expiresAtMs: ctx.now + 900_000,
  };
  ctx.put("scans", idempotencyKey, boundary);
  const { factFamily: _family, ...fields } = boundary;
  return ctx.reply("intake.inventory.boundary", {
    ...fields,
    baselineEvidenceRevision: ctx.count(baselineEvidenceRevision),
    issuedAtMs: ctx.now,
    maxPageItems: 500,
  });
}

function submit(ctx: Context) {
  const { scanBoundaryId, pageSeq } = ctx.p;
  const boundary = ctx
    .rows("scans")
    .find((scan) => scan.scanBoundaryId === scanBoundaryId);
  if (!boundary || Number(boundary.expiresAtMs) <= ctx.now)
    return ctx.refuse(409, "scan-boundary-expired");
  if (boundary.grantRevision !== ctx.p.grantRevision)
    return ctx.refuse(403, "grant-stale");
  if (
    !covers(
      ctx,
      boundary.sourceInstanceId,
      boundary.scope,
      String(boundary.factFamily),
    )
  )
    return ctx.refuse(403, "outside-scope");
  const pages = ctx
    .rows("scanPages")
    .filter((page) => page.scanBoundaryId === scanBoundaryId);
  const next = pages.length + 1 === pageSeq;
  const key = `${String(scanBoundaryId)}/${String(pageSeq)}`;
  if (next || ctx.faults.has("transaction")) ctx.put("scanPages", key, ctx.p);
  if (!next) return ctx.refuse(409, "stale-revision");
  return ctx.reply("intake.accepted", {
    acceptedCount: 0,
    ignoredStaleCount: 0,
    assignedEvidenceRevisions: [],
    recordedAtMs: ctx.now,
  });
}

export const intakeRoutes: Readonly<Record<string, Decision>> = {
  "POST /v1/intake/tracker": (ctx) => observe(ctx, "tracker"),
  "POST /v1/intake/forge": (ctx) => observe(ctx, "forge"),
  "POST /v1/intake/ci": (ctx) => observe(ctx, "ci"),
  "POST /v1/intake/inventory/start": start,
  "POST /v1/intake/inventory/submit": submit,
};
