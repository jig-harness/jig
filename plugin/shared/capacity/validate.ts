/**
 * The check a `capacity-snapshot/v1` report passes before it is printed or
 * rendered (`snapshot.ts`): every field present with its type and no field
 * the schema does not name, at any level; every count a finite number at
 * least 0; and every string one of the shapes the schema allows, a model
 * name never shaped like a credential. A report that fails names the first
 * field that does, never the value, which may be what the check kept out.
 */
import { isModelLabel, keyShaped } from "../agent-harness/token-anatomy.ts";
import { M0_TIERS } from "../model-families.ts";
import { failed, JigError, ok, type Outcome } from "../outcome.ts";
import {
  CAPACITY_SCHEMA,
  type CapacitySnapshot,
  DISPATCH_STAGES,
  ISO_SHAPE,
  MODEL_SHAPE,
  NAME_SHAPE,
  REQUIRED_DISPATCH_STAGES,
  REVIEW_STAGE,
  REVIEW_TIERS,
  SOURCE_SHAPE,
  WORKER_STATUSES,
  WORKER_USAGE_READS,
} from "./snapshot.ts";

type Value = Record<string, unknown>;

/** The first field of a report that does not have the schema's shape; it travels as a throw only to `validateSnapshot`'s catch. */
class InvalidField extends JigError<"invalid"> {
  readonly at: string;
  constructor(at: string) {
    super("invalid", `${at} is missing or has the wrong shape`);
    this.at = at;
  }
}

function fail(at: string): never {
  throw new InvalidField(at);
}

/** `value` as an object holding no field but `fields` (and `optional`). */
function obj(
  value: unknown,
  at: string,
  fields: readonly string[],
  optional: readonly string[] = [],
): Value {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    fail(at);
  const known = new Set([...fields, ...optional]);
  for (const key of Object.keys(value))
    if (!known.has(key)) fail(`${at}.${key}`);
  return value as Value;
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

function model(value: unknown, at: string): void {
  shaped(value, MODEL_SHAPE, at);
  if (!isModelLabel(value as string)) fail(at);
}

/** A name that is neither an address nor a credential. */
function plainName(value: unknown, at: string): void {
  shaped(value, SOURCE_SHAPE, at);
  if (keyShaped(value as string)) fail(at);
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
  const a = obj(value, at, ANATOMY_FIELDS);
  for (const field of ANATOMY_FIELDS) count(a[field], `${at}.${field}`);
}

function quotaReading(value: unknown, at: string): void {
  if (value === null) return;
  const q = obj(value, at, ["observedAt", "plan", "windows"]);
  shaped(q.observedAt, ISO_SHAPE, `${at}.observedAt`);
  if (q.plan !== null) plainName(q.plan, `${at}.plan`);
  list(q.windows, `${at}.windows`).forEach((w, i) => {
    const here = `${at}.windows[${i}]`;
    const window = obj(w, here, [
      "name",
      "usedPercent",
      "windowMinutes",
      "resetsAt",
    ]);
    plainName(window.name, `${here}.name`);
    count(window.usedPercent, `${here}.usedPercent`);
    countOrNull(window.windowMinutes, `${here}.windowMinutes`);
    shapedOrNull(window.resetsAt, ISO_SHAPE, `${here}.resetsAt`);
  });
}

function wall(value: unknown, at: string): void {
  if (value === null) return;
  const w = obj(value, at, ["resetAt", "refusal"]);
  shaped(w.resetAt, ISO_SHAPE, `${at}.resetAt`);
  oneOf(
    w.refusal,
    ["rate-limited", "too-costly", "unauthorized", null],
    `${at}.refusal`,
  );
}

function spent(value: unknown, at: string): void {
  if (value === null) return;
  const s = obj(value, at, ["window", "openedAt", "tokens", "complete"]);
  plainName(s.window, `${at}.window`);
  oneOf(s.complete, [true, false], `${at}.complete`);
  shaped(s.openedAt, ISO_SHAPE, `${at}.openedAt`);
  count(s.tokens, `${at}.tokens`);
}

function quota(value: unknown, at: string): void {
  const q = obj(value, at, ["reading", "wall", "spentInWindow", "spendGap"]);
  quotaReading(q.reading, `${at}.reading`);
  wall(q.wall, `${at}.wall`);
  spent(q.spentInWindow, `${at}.spentInWindow`);
  oneOf(
    q.spendGap,
    ["no-reading", "no-window", "stale", "before-data", "no-sessions", null],
    `${at}.spendGap`,
  );
}

function startup(value: unknown, at: string): void {
  if (value === null) return;
  const s = obj(value, at, ["problem", "since", "quickDeaths"]);
  oneOf(s.problem, ["sign-in", "breaker", null], `${at}.problem`);
  shapedOrNull(s.since, ISO_SHAPE, `${at}.since`);
  count(s.quickDeaths, `${at}.quickDeaths`);
}

const ACCOUNT_FIELDS = [
  "name",
  "harness",
  "launches",
  "agentHoursPerDay",
  "tokens",
  "ticks",
  "safetyCeilingPct",
  "wallHitPct",
  "manualZeroPct",
  "startup",
  "quota",
  "telemetryGap",
];

function account(value: unknown, at: string): void {
  const a = obj(value, at, ACCOUNT_FIELDS);
  shaped(a.name, NAME_SHAPE, `${at}.name`);
  shaped(a.harness, NAME_SHAPE, `${at}.harness`);
  for (const f of ["launches", "agentHoursPerDay", "ticks"])
    count(a[f], `${at}.${f}`);
  anatomy(a.tokens, `${at}.tokens`);
  for (const f of ["safetyCeilingPct", "wallHitPct", "manualZeroPct"])
    countOrNull(a[f], `${at}.${f}`);
  startup(a.startup, `${at}.startup`);
  quota(a.quota, `${at}.quota`);
  oneOf(
    a.telemetryGap,
    ["unknown-harness", "no-telemetry", "not-supplied", "truncated", null],
    `${at}.telemetryGap`,
  );
}

const STAGE_FIELDS = [
  "stage",
  "launches",
  "sessions",
  "launchesWithoutUsage",
  "tokens",
  "cacheHitPct",
  "models",
];

function stage(value: unknown, at: string): void {
  const s = obj(value, at, STAGE_FIELDS, ["tier"]);
  oneOf(s.stage, [...DISPATCH_STAGES, REVIEW_STAGE], `${at}.stage`);
  if (s.stage === REVIEW_STAGE) oneOf(s.tier, REVIEW_TIERS, `${at}.tier`);
  else if (s.tier !== undefined) fail(`${at}.tier`);
  countOrNull(s.launches, `${at}.launches`);
  count(s.sessions, `${at}.sessions`);
  count(s.launchesWithoutUsage, `${at}.launchesWithoutUsage`);
  anatomy(s.tokens, `${at}.tokens`);
  countOrNull(s.cacheHitPct, `${at}.cacheHitPct`);
  list(s.models, `${at}.models`).forEach((m, i) => {
    const here = `${at}.models[${i}]`;
    const share = obj(m, here, ["model", "tier", "tokens", "sharePct"]);
    model(share.model, `${here}.model`);
    oneOf(share.tier, [...M0_TIERS, null], `${here}.tier`);
    anatomy(share.tokens, `${here}.tokens`);
    count(share.sharePct, `${here}.sharePct`);
  });
}

type Counts = Record<(typeof ANATOMY_FIELDS)[number], number>;

/** A stage's tokens are its models' together, which the simulator reads each of. */
function totals(value: Value, at: string): void {
  const tokens = value.tokens as Counts;
  const models = value.models as { tokens: Counts }[];
  for (const field of ANATOMY_FIELDS)
    if (tokens[field] !== models.reduce((sum, m) => sum + m.tokens[field], 0))
      fail(`${at}.models`);
}

/** Required stages once, epic acceptance and each review tier at most once. */
function stageSet(stages: readonly Value[]): void {
  const keys = stages.map((s) => `${s.stage} ${s.tier ?? ""}`);
  if (new Set(keys).size !== keys.length) fail("stages");
  for (const name of REQUIRED_DISPATCH_STAGES)
    if (!keys.includes(`${name} `)) fail(`stages.${name}`);
}

const PERCENTILES = [
  "p50",
  "p75",
  "p90",
  "p95",
  "p99",
  "max",
  "samples",
  "stepMinutes",
];
const RATIOS = [
  "rearmPerPickup",
  "followupPerPickup",
  "takeoverPerPickup",
  "reviewPerPickup",
];

function coupling(value: unknown, at: string): void {
  const c = obj(value, at, [
    "pickups",
    ...RATIOS,
    "concurrency",
    "openLaunches",
  ]);
  count(c.pickups, `${at}.pickups`);
  for (const f of RATIOS) countOrNull(c[f], `${at}.${f}`);
  const p = obj(c.concurrency, `${at}.concurrency`, PERCENTILES);
  for (const f of PERCENTILES) count(p[f], `${at}.concurrency.${f}`);
  count(c.openLaunches, `${at}.openLaunches`);
}

function finding(value: unknown, at: string): void {
  const f = obj(
    value,
    at,
    ["kind", "subject", "valuePct", "thresholdPct"],
    ["model"],
  );
  oneOf(
    f.kind,
    ["frontier-on-mechanical-stage", "safety-ceiling-outage", "low-cache-hit"],
    `${at}.kind`,
  );
  shaped(f.subject, NAME_SHAPE, `${at}.subject`);
  if (f.model !== undefined) model(f.model, `${at}.model`);
  count(f.valuePct, `${at}.valuePct`);
  count(f.thresholdPct, `${at}.thresholdPct`);
}

const WORKER_TOKEN_FIELDS = ["input", "cacheWrite", "cacheRead", "output"];
const SPEND_FIELDS = [
  "briefs",
  "outcomes",
  "usage",
  "tokens",
  "costMicros",
  "pricedBriefs",
  "wallMs",
];

/** A group of briefs' spend: each tally adds up to its briefs, and at most that many were priced. */
function workerSpend(
  value: unknown,
  at: string,
  keys: readonly string[] = [],
): Value {
  const s = obj(value, at, [...SPEND_FIELDS, ...keys]);
  for (const f of ["briefs", "pricedBriefs", "wallMs"])
    count(s[f], `${at}.${f}`);
  if ((s.pricedBriefs as number) > (s.briefs as number))
    fail(`${at}.pricedBriefs`);
  for (const [field, names] of [
    ["outcomes", WORKER_STATUSES],
    ["usage", WORKER_USAGE_READS],
  ] as const) {
    const tally = obj(s[field], `${at}.${field}`, names);
    for (const name of names) count(tally[name], `${at}.${field}.${name}`);
    const sum = names.reduce((n, name) => n + (tally[name] as number), 0);
    if (sum !== s.briefs) fail(`${at}.${field}`);
  }
  const tokens = obj(s.tokens, `${at}.tokens`, WORKER_TOKEN_FIELDS);
  for (const f of WORKER_TOKEN_FIELDS)
    countOrNull(tokens[f], `${at}.tokens.${f}`);
  countOrNull(s.costMicros, `${at}.costMicros`);
  if ((s.costMicros === null) !== (s.pricedBriefs === 0))
    fail(`${at}.pricedBriefs`);
  return s;
}

function workers(value: unknown): void {
  if (value === undefined) return;
  const w = obj(
    value,
    "workers",
    ["telemetry"],
    ["total", "roles", "models", "recordsLeftOut"],
  );
  if (w.telemetry === "unreadable") {
    if (Object.keys(w).length !== 1) fail("workers");
    return;
  }
  oneOf(w.telemetry, ["read"], "workers.telemetry");
  const total = workerSpend(w.total, "workers.total");
  count(w.recordsLeftOut, "workers.recordsLeftOut");
  const unique = (keys: Set<string>, key: string, at: string) => {
    if (keys.has(key)) fail(at);
    keys.add(key);
  };
  const roleKeys = new Set<string>();
  const roles = list(w.roles, "workers.roles").map((r, i) => {
    const at = `workers.roles[${i}]`;
    const s = workerSpend(r, at, ["role"]);
    shaped(s.role, NAME_SHAPE, `${at}.role`);
    unique(roleKeys, s.role as string, `${at}.role`);
    return s;
  });
  const modelKeys = new Set<string>();
  const models = list(w.models, "workers.models").map((m, i) => {
    const at = `workers.models[${i}]`;
    const s = workerSpend(m, at, ["account", "provider", "model", "tier"]);
    shapedOrNull(s.account, NAME_SHAPE, `${at}.account`);
    shapedOrNull(s.provider, NAME_SHAPE, `${at}.provider`);
    model(s.model, `${at}.model`);
    oneOf(s.tier, [...M0_TIERS, null], `${at}.tier`);
    unique(
      modelKeys,
      JSON.stringify([s.account, s.provider, s.model]),
      `${at}.model`,
    );
    return s;
  });
  // The role and model partitions reconcile with the total: every brief has
  // exactly one role and one account, provider and model.
  const sum = (groups: Value[]) =>
    groups.reduce((n, g) => n + (g.briefs as number), 0);
  if (sum(roles) !== total.briefs) fail("workers.roles");
  if (sum(models) !== total.briefs) fail("workers.models");
}

const SNAPSHOT_FIELDS = [
  "schema",
  "generatedAt",
  "window",
  "accounts",
  "stages",
  "reviewSources",
  "coupling",
  "findings",
  "unread",
];
const UNREAD_FIELDS = [
  "receipts",
  "launchRecords",
  "startupRows",
  "sessionFiles",
];

function snapshot(value: unknown): CapacitySnapshot {
  const s = obj(value, "snapshot", SNAPSHOT_FIELDS, ["workers"]);
  oneOf(s.schema, [CAPACITY_SCHEMA], "schema");
  shaped(s.generatedAt, ISO_SHAPE, "generatedAt");
  const window = obj(s.window, "window", ["since", "until", "days"]);
  shaped(window.since, ISO_SHAPE, "window.since");
  shaped(window.until, ISO_SHAPE, "window.until");
  count(window.days, "window.days");
  list(s.accounts, "accounts").forEach((a, i) => {
    account(a, `accounts[${i}]`);
  });
  const stages = list(s.stages, "stages");
  stages.forEach((x, i) => {
    stage(x, `stages[${i}]`);
    totals(x as Value, `stages[${i}]`);
  });
  stageSet(stages as Value[]);
  list(s.reviewSources, "reviewSources").forEach((r, i) => {
    const at = `reviewSources[${i}]`;
    const source = obj(r, at, ["source", "reviews", "rowsLeftOut"]);
    plainName(source.source, `${at}.source`);
    count(source.reviews, `${at}.reviews`);
    count(source.rowsLeftOut, `${at}.rowsLeftOut`);
  });
  coupling(s.coupling, "coupling");
  list(s.findings, "findings").forEach((f, i) => {
    finding(f, `findings[${i}]`);
  });
  const unread = obj(s.unread, "unread", UNREAD_FIELDS);
  for (const f of UNREAD_FIELDS) count(unread[f], `unread.${f}`);
  workers(s.workers);
  return value as CapacitySnapshot;
}

/** `value` as a snapshot, or the first field that does not have the schema's shape or that the schema does not name. */
export function validateSnapshot(
  value: unknown,
): Outcome<CapacitySnapshot, "invalid"> {
  try {
    return ok(snapshot(value));
  } catch (error) {
    if (error instanceof InvalidField)
      return failed(
        "invalid",
        `not a ${CAPACITY_SCHEMA} report: ${error.message}`,
      );
    throw error;
  }
}
