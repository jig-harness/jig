/**
 * The check a `capacity-snapshot/v1` report passes before it is printed or
 * rendered (`snapshot.ts`): every field present with its type, every count
 * a finite number at least 0, and every string one of the shapes the
 * schema allows. A report that fails names the first field that does,
 * never the value, which may be what the check kept out.
 */
import { failed, ok, type Outcome } from "../outcome.ts";
import { M0_TIERS } from "../model-families.ts";
import {
  CAPACITY_SCHEMA,
  type CapacitySnapshot,
  DISPATCH_STAGES,
  ISO_SHAPE,
  MODEL_SHAPE,
  NAME_SHAPE,
  REVIEW_STAGE,
  REVIEW_TIERS,
} from "./snapshot.ts";

type Value = Record<string, unknown>;

class Invalid {
  readonly at: string;
  constructor(at: string) {
    this.at = at;
  }
}

function fail(at: string): never {
  throw new Invalid(at);
}

function obj(value: unknown, at: string): Value {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Value)
    : fail(at);
}

function list(value: unknown, at: string): unknown[] {
  return Array.isArray(value) ? value : fail(at);
}

function count(value: unknown, at: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    fail(at);
}

function countOrNull(value: unknown, at: string): void {
  if (value !== null) count(value, at);
}

function shaped(value: unknown, shape: RegExp, at: string): void {
  if (typeof value !== "string" || !shape.test(value)) fail(at);
}

function shapedOrNull(value: unknown, shape: RegExp, at: string): void {
  if (value !== null) shaped(value, shape, at);
}

function oneOf(value: unknown, values: readonly unknown[], at: string): void {
  if (!values.includes(value)) fail(at);
}

const ANATOMY_FIELDS = [
  "uncached",
  "cacheWrite",
  "cacheRead",
  "output",
  "reasoning",
] as const;

function anatomy(value: unknown, at: string): void {
  const a = obj(value, at);
  for (const field of ANATOMY_FIELDS) count(a[field], `${at}.${field}`);
}

function quotaReading(value: unknown, at: string): void {
  if (value === null) return;
  const q = obj(value, at);
  shaped(q.observedAt, ISO_SHAPE, `${at}.observedAt`);
  shapedOrNull(q.plan, NAME_SHAPE, `${at}.plan`);
  list(q.windows, `${at}.windows`).forEach((w, i) => {
    const window = obj(w, `${at}.windows[${i}]`);
    shaped(window.name, NAME_SHAPE, `${at}.windows[${i}].name`);
    count(window.usedPercent, `${at}.windows[${i}].usedPercent`);
    countOrNull(window.windowMinutes, `${at}.windows[${i}].windowMinutes`);
    shapedOrNull(window.resetsAt, ISO_SHAPE, `${at}.windows[${i}].resetsAt`);
  });
}

function account(value: unknown, at: string): void {
  const a = obj(value, at);
  shaped(a.name, NAME_SHAPE, `${at}.name`);
  shaped(a.harness, NAME_SHAPE, `${at}.harness`);
  count(a.launches, `${at}.launches`);
  count(a.agentHoursPerDay, `${at}.agentHoursPerDay`);
  anatomy(a.tokens, `${at}.tokens`);
  count(a.ticks, `${at}.ticks`);
  for (const f of ["safetyCeilingPct", "wallHitPct", "manualZeroPct"])
    countOrNull(a[f], `${at}.${f}`);
  if (a.startup !== null) {
    const s = obj(a.startup, `${at}.startup`);
    oneOf(s.problem, ["sign-in", "breaker", null], `${at}.startup.problem`);
    shapedOrNull(s.since, ISO_SHAPE, `${at}.startup.since`);
    count(s.quickDeaths, `${at}.startup.quickDeaths`);
  }
  const quota = obj(a.quota, `${at}.quota`);
  quotaReading(quota.reading, `${at}.quota.reading`);
  if (quota.wall !== null) {
    const wall = obj(quota.wall, `${at}.quota.wall`);
    shaped(wall.resetAt, ISO_SHAPE, `${at}.quota.wall.resetAt`);
    oneOf(
      wall.refusal,
      ["rate-limited", "too-costly", "unauthorized", null],
      `${at}.quota.wall.refusal`,
    );
  }
  oneOf(
    a.telemetryGap,
    ["unknown-harness", "no-telemetry", "not-supplied", null],
    `${at}.telemetryGap`,
  );
}

function stage(value: unknown, at: string): void {
  const s = obj(value, at);
  oneOf(s.stage, [...DISPATCH_STAGES, REVIEW_STAGE], `${at}.stage`);
  if (s.stage === REVIEW_STAGE) oneOf(s.tier, REVIEW_TIERS, `${at}.tier`);
  else if (s.tier !== undefined) fail(`${at}.tier`);
  countOrNull(s.launches, `${at}.launches`);
  count(s.sessions, `${at}.sessions`);
  count(s.launchesWithoutUsage, `${at}.launchesWithoutUsage`);
  anatomy(s.tokens, `${at}.tokens`);
  countOrNull(s.cacheHitPct, `${at}.cacheHitPct`);
  list(s.models, `${at}.models`).forEach((m, i) => {
    const model = obj(m, `${at}.models[${i}]`);
    shaped(model.model, MODEL_SHAPE, `${at}.models[${i}].model`);
    oneOf(model.tier, [...M0_TIERS, null], `${at}.models[${i}].tier`);
    anatomy(model.tokens, `${at}.models[${i}].tokens`);
    count(model.sharePct, `${at}.models[${i}].sharePct`);
  });
}

function coupling(value: unknown, at: string): void {
  const c = obj(value, at);
  count(c.pickups, `${at}.pickups`);
  for (const f of [
    "rearmPerPickup",
    "followupPerPickup",
    "takeoverPerPickup",
    "reviewPerPickup",
  ])
    countOrNull(c[f], `${at}.${f}`);
  const p = obj(c.concurrency, `${at}.concurrency`);
  for (const f of [
    "p50",
    "p75",
    "p90",
    "p95",
    "p99",
    "max",
    "samples",
    "stepMinutes",
  ])
    count(p[f], `${at}.concurrency.${f}`);
  count(c.openLaunches, `${at}.openLaunches`);
}

function finding(value: unknown, at: string): void {
  const f = obj(value, at);
  oneOf(
    f.kind,
    ["frontier-on-mechanical-stage", "safety-ceiling-outage", "low-cache-hit"],
    `${at}.kind`,
  );
  shaped(f.subject, NAME_SHAPE, `${at}.subject`);
  if (f.model !== undefined) shaped(f.model, MODEL_SHAPE, `${at}.model`);
  count(f.valuePct, `${at}.valuePct`);
  count(f.thresholdPct, `${at}.thresholdPct`);
}

function snapshot(value: unknown): CapacitySnapshot {
  const s = obj(value, "snapshot");
  oneOf(s.schema, [CAPACITY_SCHEMA], "schema");
  shaped(s.generatedAt, ISO_SHAPE, "generatedAt");
  const window = obj(s.window, "window");
  shaped(window.since, ISO_SHAPE, "window.since");
  shaped(window.until, ISO_SHAPE, "window.until");
  count(window.days, "window.days");
  list(s.accounts, "accounts").forEach((a, i) => {
    account(a, `accounts[${i}]`);
  });
  list(s.stages, "stages").forEach((x, i) => {
    stage(x, `stages[${i}]`);
  });
  list(s.reviewSources, "reviewSources").forEach((r, i) => {
    const source = obj(r, `reviewSources[${i}]`);
    shaped(source.source, NAME_SHAPE, `reviewSources[${i}].source`);
    count(source.reviews, `reviewSources[${i}].reviews`);
    count(source.rowsLeftOut, `reviewSources[${i}].rowsLeftOut`);
  });
  coupling(s.coupling, "coupling");
  list(s.findings, "findings").forEach((f, i) => {
    finding(f, `findings[${i}]`);
  });
  const unread = obj(s.unread, "unread");
  for (const f of ["receipts", "launchRecords", "sessionFiles"])
    count(unread[f], `unread.${f}`);
  return value as CapacitySnapshot;
}

/** `value` as a snapshot, or the first field that does not have the schema's shape. */
export function validateSnapshot(
  value: unknown,
): Outcome<CapacitySnapshot, "invalid"> {
  try {
    return ok(snapshot(value));
  } catch (error) {
    if (error instanceof Invalid)
      return failed(
        "invalid",
        `not a ${CAPACITY_SCHEMA} report: ${error.at} is missing or has the wrong shape`,
      );
    throw error;
  }
}
