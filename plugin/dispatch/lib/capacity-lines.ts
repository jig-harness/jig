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
