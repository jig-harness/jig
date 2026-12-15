/**
 * The text report. It opens with what it is (a demonstration or an
 * observation) and its coverage, and ends with what it cannot claim.
 */
import type { Evidence } from "./evidence.ts";
import type { Finding, Replay } from "./findings.ts";
import { digest, type Protocol } from "./protocol.ts";
import type { Interval, Medians } from "./measures.ts";
import { isoFromMs } from "../../plugin/shared/time.ts";
import type { Track, WinResult } from "./tracks.ts";

export interface Source {
  kind: "demonstration" | "observation";
  label: string;
}

const day = (ms: number) => isoFromMs(ms).slice(0, 10);
const minute = (ms: number) => `${isoFromMs(ms).slice(0, 16)}Z`;
const pct = (x: number) => `${Math.round(x * 100)}%`;
const points = (x: number) => `${x >= 0 ? "+" : ""}${Math.round(x * 100)}`;
const span = (i: Interval, f: (x: number) => string) =>
  f(i.low) === f(i.high) ? f(i.low) : `${f(i.low)} to ${f(i.high)}`;
const num = (x: number | null) =>
  x === null ? "-" : String(Math.round(x * 10) / 10);
const meds = (m: Medians) =>
  `medians: rounds ${num(m.rounds)}, interventions ${num(m.interventions)}, answer ${num(m.answerHours)} h`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function protocolLine(p: Protocol): string[] {
  return [
    `Protocol ${digest(p)}, declared before scoring (the digest changes if any value does):`,
    `  decision owner: ${p.decisionOwner}; windows of ${p.windowDays} days, baseline ${plural(p.baselineWindows, "window")} pooled`,
    `  minimum sample ${p.minSample}, per workload ${p.minPerStratum}; coverage floor ${pct(p.coverageFloor)}; comparable share of the baseline mix at least ${pct(p.minComparable)}`,
    `  worse at ${points(p.worseMargin)} points, clear within ${points(p.recoveryMargin)} points; warn after ${p.warnWindows} worse windows in a row, recover after ${p.recoverWindows} clear`,
    `  limits: more than ${p.limits.lateRounds} review rounds, ${p.limits.interventions} or more unplanned interventions, first answer over ${p.limits.answerHours} h`,
    `  opposing edits: an undo reverses at least ${pct(p.opposing.minReversedShare)} of a change's lines; a path warns at ${p.opposing.minUndos} undos between owners`,
  ];
}

function windowRow(w: WinResult, p: Protocol): string {
  const t = w.tally;
  const head = `    ${day(w.from)}  ${t.over} of ${t.den} over (open ${t.open}, unknown ${t.unknown}), coverage ${pct(w.coverage)}, share ${span(w.bounds, pct)}`;
  const change = w.raw
    ? `; change ${span(w.raw, points)} points` +
      (w.like ? `, like for like ${span(w.like, points)}` : "")
    : "";
  // A rise that vanishes against the baseline's mix is a shift in the work, not deterioration.
  const mix =
    w.raw && w.raw.low >= p.worseMargin && w.state !== "worse"
      ? " (a shift in the mix of work, not deterioration)"
      : "";
  return `${head}${change}; ${meds(w.medians)}: ${w.state}${w.why ? ` (${w.why})` : ""}${mix}`;
}

function trackLines(t: Track, p: Protocol): string[] {
  const b = t.baseline;
  const head = `  ${t.label} [${t.kind}]: baseline ${b.tally.over} of ${b.tally.den} over, coverage ${pct(b.coverage)}${b.why ? `, withheld: ${b.why}` : ""}; ${t.windows.map((w) => w.state).join(", ") || "no judged window"}${t.status === "none" ? "" : ` -> ${t.status}`}`;
  const shown =
    t.status !== "none" ||
    t.windows.some((w) => w.raw && w.raw.low >= p.worseMargin);
  return shown ? [head, ...t.windows.map((w) => windowRow(w, p))] : [head];
}

function signalLines(f: Finding): string[] {
  const clears = f.components
    .filter((c) => c.status === "warning")
    .map((c) => c.clears);
  return [
    ...(f.signalMissing
      ? [
          "  The warning stands: the latest windows cannot say whether it persists. A missing signal is not recovery.",
        ]
      : []),
    ...(f.state === "warning"
      ? [`  What would clear it: ${clears.join("; or ")}.`]
      : []),
  ];
}

function actLines(f: Finding): string[] {
  const stop =
    f.state === "recovered"
      ? "  A stop is still in force. The finding has recovered: a person may resume. Nothing resumes by itself."
      : "  A stop is in force. Nothing resumes by itself.";
  return [
    ...f.repairs.map((r) => `  linked repair ${r.change}: ${r.recheck}`),
    ...f.acts.map(
      (a) => `  ${minute(a.at)} ${a.by} chose to ${a.act}: ${a.reason}`,
    ),
    ...(f.stopInForce ? [stop] : []),
  ];
}

function pauseLines(f: Finding): string[] {
  if (f.state !== "warning") return [];
  const items = f.pause.map(
    (x) => `    ${x.id} (${x.kind}, ${x.scope}) ${x.effect}: ${x.why}`,
  );
  return [
    "  Pause preview (nothing is paused): a scoped pause would affect:",
    ...(items.length > 0 ? items : ["    no pending work in these scopes"]),
  ];
}

function findingLines(f: Finding): string[] {
  return [
    `${f.id}  ${f.state.toUpperCase()}  owner: ${f.owner}  scopes: ${f.scopes.join(", ")}`,
    `  first seen ${day(f.firstSeen)}, last seen ${day(f.lastSeen)}, raised ${day(f.raisedAt)}; origin ${f.origin} is a lead to check, not a proven cause`,
    ...f.components.map(
      (c) => `  ${c.label}: ${c.status}, latest window ${c.latest}`,
    ),
    ...signalLines(f),
    ...actLines(f),
    ...pauseLines(f),
  ];
}

export function report(
  ev: Evidence,
  p: Protocol,
  r: Replay,
  source: Source,
): string {
  const { ctx, scopes, line, paths, findings } = r.analysis;
  const all = [...ctx.baseline, ...ctx.judged];
  const out: string[] = [
    source.kind === "demonstration"
      ? `Recurring rework replay: a demonstration on synthetic evidence (${source.label}), not an observation of any line.`
      : `Recurring rework replay: an observation of ${source.label}.`,
    `Coverage: ${all.filter((w) => w.observed).length} of ${all.length} windows fully observed, to ${day(ev.cut)}; ${plural(ev.changes.length, "change")}; baseline is the first ${plural(ctx.baseline.length, "window")}, ${plural(ctx.judged.length, "window")} judged.`,
    "",
    ...protocolLine(p),
    "",
    findings.length === 0
      ? "No finding: nothing warned."
      : `${plural(findings.length, "finding")}:`,
    ...findings.flatMap((f) => ["", ...findingLines(f)]),
  ];
  for (const x of r.unmatched)
    out.push(
      "",
      `Repair claim ${x.change} names ${x.claims}: ${x.why}. It counts as ordinary work.`,
    );
  for (const a of r.unmatchedActs)
    out.push(
      "",
      `${a.by}'s ${a.act} at ${minute(a.at)} names ${a.finding}, which this replay did not raise.`,
    );
  out.push(
    "",
    "Windows by scope (states, oldest first; detail where a measure warned):",
  );
  for (const [name, tracks] of Object.entries(scopes))
    out.push(` ${name}`, ...tracks.flatMap((t) => trackLines(t, p)));
  if (line)
    out.push(
      " the line without the scopes that warned",
      ...line.flatMap((t) => trackLines(t, p)),
    );
  if (paths.length > 0) {
    out.push("", "Opposing edits (paths touched by two or more changes):");
    for (const x of paths) {
      const n = (k: string) => x.undos.filter((u) => u.kind === k).length;
      out.push(
        `  ${x.path}: ${plural(x.changes, "change")}; undos: ${n("opposed")} between owners, ${n("self")} by the same owner, ${n("revert")} stated reverts; overlap only: ${x.overlap}; ${x.status === "none" ? "no warning" : x.status}`,
      );
    }
  }
  for (const v of r.statedReverts)
    out.push(
      `  stated revert: ${v.change} reverts ${v.reverts} (${v.reason}); not counted as opposing edits`,
    );
  out.push(
    "",
    "What this cannot claim:",
    "  - The windows are judged with everything known at the cut, not as they looked live.",
    "  - A share is no proof of cause, and an origin is a lead to check.",
    "  - It changes no policy, pauses nothing, files nothing and starts no run; a person decides.",
    ...(source.kind === "demonstration"
      ? [
          "  - Synthetic evidence shows how the rules behave. It says nothing about any real line.",
        ]
      : []),
  );
  return out.join("\n");
}
