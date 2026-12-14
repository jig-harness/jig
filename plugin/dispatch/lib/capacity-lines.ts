/** A `capacity-snapshot/v1` report as lines for a person: `jig dispatch capacity` without `--json`. */
import {
  anatomyTotal,
  type TokenAnatomy,
} from "../../shared/agent-harness/token-anatomy.ts";
import type {
  AccountTelemetry,
  CapacitySnapshot,
  Finding,
  StageAnatomy,
  WorkerModelSpend,
  WorkerRoleSpend,
  WorkerSpend,
} from "../../shared/capacity/snapshot.ts";

/** A token count as a person reads it: `1.2M`, `340k`. */
function tokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(n);
}

function pct(n: number | null): string {
  return n === null ? "-" : `${n.toFixed(1)}%`;
}

function anatomy(a: TokenAnatomy): string {
  return `${tokens(anatomyTotal(a))} (uncached ${tokens(a.uncached)}, cache write ${tokens(a.cacheWrite)}, cache read ${tokens(a.cacheRead)}, output ${tokens(a.output)}, reasoning ${tokens(a.reasoning)})`;
}

function spend(a: AccountTelemetry): string {
  const spent = a.quota.spentInWindow;
  if (spent !== null)
    return `; ${spent.complete ? "" : "at least "}${tokens(spent.tokens)} spent since its ${spent.window} window opened`;
  return a.quota.spendGap === null || a.quota.spendGap === "no-reading"
    ? ""
    : `; spend in its window unknown (${a.quota.spendGap})`;
}

function quota(a: AccountTelemetry): string {
  const parts: string[] = [];
  for (const w of a.quota.reading?.windows ?? [])
    parts.push(
      `${w.name} ${w.usedPercent}%${w.windowMinutes === null ? "" : ` of ${w.windowMinutes} min`}`,
    );
  if (a.quota.wall !== null) parts.push(`walled until ${a.quota.wall.resetAt}`);
  const read = a.quota.reading;
  const asOf = read === null ? "" : ` as of ${read.observedAt}`;
  return (
    (parts.length === 0 ? "no reading" : parts.join(", ")) + asOf + spend(a)
  );
}

function accountLine(a: AccountTelemetry): string {
  const fault =
    a.startup?.problem == null ? "" : `, startup fault ${a.startup.problem}`;
  const gap =
    a.telemetryGap === null
      ? ""
      : `, tokens ${a.telemetryGap === "truncated" ? "partly " : ""}unread (${a.telemetryGap})`;
  return `  ${a.name} (${a.harness}): ${a.launches} launches, ${a.agentHoursPerDay} agent-hours/day, ceiling ${pct(a.safetyCeilingPct)}, wall ${pct(a.wallHitPct)}, manual 0 ${pct(a.manualZeroPct)} of ${a.ticks} ticks; quota ${quota(a)}${fault}${gap}`;
}

function stageLine(s: StageAnatomy): string {
  const name = s.tier === undefined ? s.stage : `${s.stage} ${s.tier}`;
  const unread =
    s.launchesWithoutUsage > 0
      ? ` (${s.launchesWithoutUsage} with no session read)`
      : "";
  const count =
    s.launches === null
      ? `${s.sessions} sessions`
      : `${s.launches} launches${unread}`;
  const models = s.models
    .slice(0, 3)
    .map((m) => `${m.model} ${m.sharePct}%`)
    .join(", ");
  return `  ${name}: ${count}, ${anatomy(s.tokens)}, cache hit ${pct(s.cacheHitPct)}${models === "" ? "" : `; ${models}`}`;
}

function findingLine(f: Finding): string {
  if (f.kind === "frontier-on-mechanical-stage")
    return `  frontier model ${f.model} on the mechanical stage ${f.subject}: ${f.valuePct}% of its tokens (finding at ${f.thresholdPct}%)`;
  if (f.kind === "safety-ceiling-outage")
    return `  account ${f.subject} held at its safety ceiling in ${f.valuePct}% of ticks (finding above ${f.thresholdPct}%)`;
  return `  stage ${f.subject} reads ${f.valuePct}% of its input from the cache (finding below ${f.thresholdPct}%)`;
}

function count(n: number | null): string {
  return n === null ? "-" : tokens(n);
}

/** A share of a group's briefs, or `-` with none. */
function share(part: number, whole: number): string {
  return pct(whole === 0 ? null : (100 * part) / whole);
}

/**
 * A cost in micro-dollars as a person reads it: `$1.80`, `$0.1234`,
 * `$0.000050`. A nonzero cost never reads as zero, and a floor (a lower
 * bound) is rounded down, so the display never exceeds the cost it stands
 * for.
 */
function usd(micros: number, floor: boolean): string {
  if (micros === 0) return "$0.00";
  const decimals = micros >= 1_000_000 ? 2 : micros >= 100 ? 4 : 6;
  const unit = 10 ** (6 - decimals);
  const rounded = (floor ? Math.floor : Math.round)(micros / unit) * unit;
  return `$${(rounded / 1_000_000).toFixed(decimals)}`;
}

/**
 * A group of worker briefs: how they ended, what they spent, and whether
 * that is all of it. `floor` marks a group in a section that left lines
 * out which may hold more briefs, so its briefs, spend and shares are a
 * lower bound, not the whole.
 */
function workerSpend(w: WorkerSpend, floor = false): string {
  const t = w.tokens;
  const known = [t.input, t.cacheWrite, t.cacheRead, t.output].filter(
    (n): n is number => n !== null,
  );
  const short = w.usage.partial + w.usage.unavailable;
  const incomplete = short > 0 || floor;
  const total =
    known.length === 0
      ? "tokens unknown"
      : `${incomplete ? "at least " : ""}${tokens(known.reduce((a, b) => a + b, 0))} tokens (input ${count(t.input)}, cache write ${count(t.cacheWrite)}, cache read ${count(t.cacheRead)}, output ${count(t.output)})`;
  const read =
    short === 0
      ? ""
      : `, usage of ${short} not read in full (${w.usage.partial} partial, ${w.usage.unavailable} unavailable)`;
  const costFloor = w.pricedBriefs < w.briefs || floor;
  const cost =
    w.costMicros === null
      ? "cost unknown"
      : `${costFloor ? "at least " : ""}${usd(w.costMicros, costFloor)} over ${w.pricedBriefs} priced`;
  const o = w.outcomes;
  const shares = `failure ${share(o.failed, w.briefs)}, timeout ${share(o.timeout, w.briefs)}, blocked ${share(o.blocked, w.briefs)}${floor ? ` (over the ${w.briefs} counted briefs)` : ""}`;
  return `${floor ? "at least " : ""}${w.briefs} briefs (ok ${o.ok}, blocked ${o.blocked}, failed ${o.failed}, timeout ${o.timeout}, refused ${o.refused}; ${shares}), ${total}${read}, ${cost}, ${(w.wallMs / 3_600_000).toFixed(2)} agent-hours`;
}

function workerRoleLine(r: WorkerRoleSpend, floor = false): string {
  return `  role ${r.role}: ${workerSpend(r, floor)}`;
}

function workerModelLine(m: WorkerModelSpend, floor = false): string {
  const on = [m.account, m.provider].filter((n) => n !== null).join(" via ");
  return `  model ${m.model}${on === "" ? "" : ` on ${on}`}: ${workerSpend(m, floor)}`;
}

/** The worker section, reported beside the stages and never added to them. */
function workerLines(w: CapacitySnapshot["workers"]): string[] {
  if (w === undefined) return [];
  if (w.telemetry === "unreadable")
    return [
      "workers: the jig worker telemetry did not read; worker spend unknown",
    ];
  const floor = w.recordsLeftOut > 0;
  const leftOut = floor
    ? `; ${w.recordsLeftOut} line(s) left out (they may hold more briefs), so these totals are a floor`
    : "";
  return [
    `workers (jig worker briefs, counted beside the stages, not in them): ${workerSpend(w.total, floor)}${leftOut}`,
    ...w.roles.map((r) => workerRoleLine(r, floor)),
    ...w.models.map((m) => workerModelLine(m, floor)),
  ];
}

export function capacityLines(s: CapacitySnapshot): string[] {
  const c = s.coupling;
  const per = (n: number | null) => (n === null ? "-" : String(n));
  const lines = [
    `capacity over the ${s.window.days} days from ${s.window.since} to ${s.window.until}`,
    "accounts:",
    ...s.accounts.map(accountLine),
    "stages:",
    ...s.stages.map(stageLine),
    `coupling: ${c.pickups} pickups; per pickup: rearm ${per(c.rearmPerPickup)}, followup ${per(c.followupPerPickup)}, takeover ${per(c.takeoverPerPickup)}, review ${per(c.reviewPerPickup)}`,
    `concurrency: p50 ${c.concurrency.p50}, p75 ${c.concurrency.p75}, p90 ${c.concurrency.p90}, p95 ${c.concurrency.p95}, p99 ${c.concurrency.p99}, max ${c.concurrency.max} launches at once (${c.concurrency.samples} samples, every ${c.concurrency.stepMinutes} min; ${c.openLaunches} launches with no recorded end)`,
  ];
  if (s.reviewSources.length > 0)
    lines.push(
      `review sources: ${s.reviewSources.map((r) => `${r.source} ${r.reviews} reviews${r.rowsLeftOut > 0 ? ` (${r.rowsLeftOut} rows left out)` : ""}`).join(", ")}`,
    );
  lines.push(...workerLines(s.workers));
  lines.push(
    s.findings.length === 0 ? "findings: none" : "findings:",
    ...s.findings.map(findingLine),
  );
  const { receipts, launchRecords, startupRows, sessionFiles } = s.unread;
  if (receipts + launchRecords + startupRows + sessionFiles > 0)
    lines.push(
      `incomplete: ${receipts} receipt(s), ${launchRecords} launch record(s), ${startupRows} startup row(s) and ${sessionFiles} session file(s) or directories did not read and are left out`,
    );
  return lines;
}
