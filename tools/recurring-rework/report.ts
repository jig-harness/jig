/**
 * The text report. It opens with what it is (a demonstration or an
 * observation) and its coverage, and ends with what it cannot claim.
 */
import type { Evidence } from "./evidence.ts";
import type { Finding, Replay } from "./findings.ts";
import { digest, type Protocol } from "./protocol.ts";
import type { Interval, Summary } from "./measures.ts";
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
function summaryText(m: Summary): string {
  const a = m.answer;
  const wait =
    a.waiting > 0 ? `, oldest open wait ${num(a.oldestWaitHours)} h` : "";
  return `rounds: median ${num(m.rounds.median)} over ${m.rounds.collected} collected; interventions: ${m.interventions.total} in total over ${m.interventions.collected} collected; first answer: median ${num(a.median)} h over ${a.answered} answered of ${a.asked} asked (answered only, so it hides the longest waits), ${a.waiting} still waiting${wait}`;
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function protocolLine(p: Protocol): string[] {
  return [
    `Protocol ${digest(p)}, declared before scoring (the digest changes if any value does):`,
    `  decision owner: ${p.decisionOwner}; windows of ${p.windowDays} days from ${p.windowAnchor}, baseline ${plural(p.baselineWindows, "window")} pooled`,
    `  minimum sample ${p.minSample}, per workload ${p.minPerStratum}; coverage floor ${pct(p.coverageFloor)}; at least ${pct(p.minComparable)} of the baseline's changes and of the window's in workloads both have enough of`,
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
    w.raw &&
    w.raw.low >= p.worseMargin &&
    (w.state === "clear" || w.state === "steady")
      ? " (a shift in the mix of work, not deterioration)"
      : "";
  return `${head}${change}; ${summaryText(w.summary)}: ${w.state}${w.why ? ` (${w.why})` : ""}${mix}`;
}

function trackLines(t: Track, p: Protocol): string[] {
  const b = t.baseline;
  const head = `  ${t.label} [${t.kind}]: baseline ${b.tally.over} of ${b.tally.den} over, coverage ${pct(b.coverage)}${b.why ? `, withheld: ${b.why}` : ""}; ${t.windows.map((w) => w.state).join(", ") || "no judged window"}${t.status === "none" ? "" : ` -> ${t.status}`}`;
  const shown =
    t.status !== "none" ||
    t.windows.some((w) => w.raw && w.raw.low >= p.worseMargin);
  return shown ? [head, ...t.windows.map((w) => windowRow(w, p))] : [head];
}

function clearLines(f: Finding): string[] {
  const warning = f.components.filter((c) => c.status === "warning");
  const texts = [...new Set(warning.map((c) => c.clears))];
  if (warning.length === 1) return [`  What would clear it: ${texts[0]}.`];
  if (texts.length === 1)
    return [
      `  What would clear it: all ${warning.length} warning components must clear, each by ${texts[0]}.`,
    ];
  return [
    `  What would clear it: all ${warning.length} warning components must clear:`,
    ...texts.map(
      (t) =>
        `    ${warning
          .filter((c) => c.clears === t)
          .map((c) => c.label)
          .join("; ")}: ${t}`,
    ),
  ];
}

function signalLines(f: Finding): string[] {
  return [
    ...(f.signalMissing
      ? [
          "  The warning stands: the latest windows cannot say whether it persists. A missing signal is not recovery.",
        ]
      : []),
    ...(f.state === "warning" ? clearLines(f) : []),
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
    ...(f.lineWide
      ? [
          "  No narrower scope warned alone: each of these scopes was judged alone and none warned on it; only the line without the scopes that did warn on a measure does.",
        ]
      : []),
    ...(f.returns > 0
      ? [`  It has returned ${plural(f.returns, "time")} after recovering.`]
      : []),
    ...f.components.map(
      (c) => `  ${c.scope}: ${c.label}: ${c.status}, latest window ${c.latest}`,
    ),
    ...signalLines(f),
    ...actLines(f),
    ...pauseLines(f),
  ];
}

function headerLines(
  ev: Evidence,
  p: Protocol,
  r: Replay,
  source: Source,
): string[] {
  const { ctx, findings } = r.analysis;
  const all = [...ctx.baseline, ...ctx.judged];
  return [
    source.kind === "demonstration"
      ? `Recurring rework replay: a demonstration on synthetic evidence (${source.label}), not an observation of any line.`
      : `Recurring rework replay: an observation of ${source.label}.`,
    `Coverage: ${all.filter((w) => w.observed).length} of ${all.length} whole windows fully observed, to ${day(ev.cut)}; ${plural(ev.changes.length, "change")}; baseline is the first ${plural(ctx.baseline.length, "window")}, ${plural(ctx.judged.length, "window")} judged.`,
    ...(ctx.leftOut > 0
      ? [
          `${plural(ctx.leftOut, "change")} started before the first whole window and ${ctx.leftOut === 1 ? "is" : "are"} left out of the measures.`,
        ]
      : []),
    ...(ctx.notYet > 0
      ? [
          `${plural(ctx.notYet, "change")} started in the window still open at the cut and ${ctx.notYet === 1 ? "is" : "are"} left out of the measures.`,
        ]
      : []),
    "",
    ...protocolLine(p),
    "",
    findings.length === 0
      ? "No finding: nothing warned."
      : `${plural(findings.length, "finding")}:`,
    ...findings.flatMap((f) => ["", ...findingLines(f)]),
  ];
}

/** Claims and acts the replay could not place on a finding. */
function noteLines(r: Replay): string[] {
  return [
    ...r.unmatched.flatMap((x) => [
      "",
      `Repair claim ${x.change} names ${x.claims}: ${x.why}. It counts as ordinary work.`,
    ]),
    ...r.orphaned.flatMap((x) => [
      "",
      `Repair claim ${x.change} named ${x.claims}, which the replay had raised when the change started. With this repair left out that finding no longer appears, and the change stays left out of the measures.`,
    ]),
    ...r.unmatchedActs.flatMap((a) => [
      "",
      `${a.by}'s ${a.act} at ${minute(a.at)} names ${a.finding}, which this replay did not raise.`,
    ]),
  ];
}

function scopeLines(r: Replay, p: Protocol): string[] {
  const { scopes, line } = r.analysis;
  return [
    "",
    "Windows by scope (states, oldest first; detail where a measure warned):",
    ...Object.entries(scopes).flatMap(([name, tracks]) => [
      ` ${name}`,
      ...tracks.flatMap((t) => trackLines(t, p)),
    ]),
    ...(line
      ? [
          " the line, each measure without the scopes that warned on it",
          ...line.flatMap((t) => trackLines(t, p)),
        ]
      : []),
  ];
}

function pathLines(r: Replay): string[] {
  const { paths } = r.analysis;
  const one = (x: Replay["analysis"]["paths"][number]) => {
    const n = (k: string) => x.undos.filter((u) => u.kind === k).length;
    return `  ${x.path}: ${plural(x.changes, "change")}; undos: ${n("opposed")} between owners, ${n("self")} by the same owner, ${n("revert")} stated reverts; overlap only: ${x.overlap}; ${x.status === "none" ? "no warning" : x.status}`;
  };
  return [
    ...(paths.length > 0
      ? [
          "",
          "Opposing edits (paths touched by two or more changes):",
          ...paths.map(one),
        ]
      : []),
    ...r.statedReverts.map(
      (v) =>
        `  stated revert: ${v.change} reverts ${v.reverts} (${v.reason}); not counted as opposing edits`,
    ),
  ];
}

export function report(
  ev: Evidence,
  p: Protocol,
  r: Replay,
  source: Source,
): string {
  return [
    ...headerLines(ev, p, r, source),
    ...noteLines(r),
    ...scopeLines(r, p),
    ...pathLines(r),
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
  ].join("\n");
}
