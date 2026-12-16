/**
 * The study as text for a person: what the rows can speak for first, then
 * the queue, the comparison, the replay and its sensitivity, and last what
 * none of it can claim.
 */
import { isoFromMs } from "../../plugin/shared/time.ts";
import type { Scope, Study, StudyOptions, Totals } from "./analyse.ts";
import type { WindowCoverage } from "./coverage.ts";
import type { ClosedBy } from "./episodes.ts";
import type { CauseRow, Spread } from "./measures.ts";
import type { Judged, ReplaySummary } from "./replay.ts";
import type { Rule } from "./rule.ts";
import type { Effort } from "./work.ts";

export interface ReportSource {
  /** `observation` for a real log, `demonstration` for a synthetic scenario. */
  kind: "observation" | "demonstration";
  /** The files read, or the scenario's name and description. */
  label: string;
  rows: number;
  unreadable: number;
  repeated: number;
  /** Forge fact lines read, and how many did not read. */
  facts: number;
  factsUnreadable: number;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LISTED = 10;

const at = (ms: number) => `${isoFromMs(ms).slice(0, 16)}Z`;
const hours = (ms: number) => `${(ms / HOUR).toFixed(1)} h`;
const span = (ms: number) =>
  ms >= 2 * DAY ? `${(ms / DAY).toFixed(1)} d` : hours(ms);
const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, one: string, many: string) =>
  `${count(n)} ${n === 1 ? one : many}`;
const share = (n: number) => `${(n * 100).toFixed(1)}%`;
const maybe = (ms: number | null) => (ms === null ? "–" : span(ms));
const figure = (n: number | null) =>
  n === null ? "–" : Number.isInteger(n) ? count(n) : n.toFixed(2);

function spreadText(s: Spread): string {
  return s.count === 0
    ? "none"
    : `${count(s.count)} (median ${maybe(s.medianMs)}, 90th percentile ${maybe(s.p90Ms)})`;
}

function effortText(name: string, e: Effort): string {
  return `${name} ${count(e.count)} (${hours(e.ms)})`;
}

function table(head: string[], rows: string[][]): string[] {
  return [
    `  | ${head.join(" | ")} |`,
    `  | ${head.map(() => "---").join(" | ")} |`,
    ...rows.map((r) => `  | ${r.join(" | ")} |`),
  ];
}

export function ruleText(rule: Rule): string {
  return `hold new pickups while at least ${rule.holdDepth} wait and the oldest has waited ${hours(rule.holdAgeMs)}; resume at ${rule.resumeDepth} or fewer`;
}

function header(
  study: Study,
  options: StudyOptions,
  source: ReportSource,
): string[] {
  const scope = {
    review: "review needs and ready pull requests",
    needs: "review needs only",
    ready: "ready pull requests only",
  }[options.scope];
  const days = (options.window.toMs - options.window.fromMs) / DAY;
  const what =
    source.kind === "observation"
      ? "observation of real work"
      : "demonstration on synthetic rows, not an observation";
  return [
    "Review capacity study (experimental and read-only)",
    "It shows which new pickups would have waited and why. It changes no dispatch decision, and it does not show time saved.",
    "",
    `Source    ${what}: ${source.label}; ${count(source.rows)} rows, ${count(source.unreadable)} lines unreadable, ${count(source.repeated)} repeated keys; ${count(source.facts)} forge facts, ${count(source.factsUnreadable)} forge fact lines unreadable`,
    `Window    ${at(options.window.fromMs)} to ${at(options.window.toMs)} (${days.toFixed(1)} days); ${scope}; ${options.pool ? "one queue for every repository" : `one queue per repository (${study.queues.length})`}`,
    `Rule      ${ruleText(options.rule)}`,
  ];
}

/** The protocol fixed before scoring, kept in the report (`design/review-capacity-study.md`). */
const PROTOCOL = [
  "",
  "Protocol (fixed before scoring)",
  "  question        would a start limit on new pickups, keyed to the review queue, have held work while the queue was deep and old, and does the queue's depth go with lost readiness and longer waits per merged pull request?",
  "  decision owner  the maintainer who sets a line's intake; the study informs that decision and makes none",
  "  acting          arrivals outpace clearances over the window and its last week; the comparison is not withheld and the deeper window's wait and lost readiness per merged pull request are higher; the replay holds more new pickups than it starts, in more than one stretch, with unknown not outnumbering the held, and the nearest sensitivity rows show the same",
  "  withholding     a window observed below the coverage floor; rows that do not reach back before need rows began (when needs count); a window that merged nothing; queues about as deep; unknown verdicts outnumbering either decisive one",
];

function gapLines(cov: WindowCoverage): string[] {
  const listed = cov.gaps
    .slice(0, LISTED)
    .map(
      (g) =>
        `    ${at(g.fromMs)} to ${at(g.toMs)} (${span(g.toMs - g.fromMs)}): ${g.reason}${g.repo === null ? "" : ` (${g.repo})`}`,
    );
  const more =
    cov.gaps.length > LISTED
      ? [`    and ${count(cov.gaps.length - LISTED)} more (--json lists them)`]
      : [];
  return [...listed, ...more];
}

function startLine(study: Study, scope: Scope): string {
  if (scope === "ready")
    return "  no row marks a pull request already ready when the rows begin, so no pickup is judged clear on the ready queue alone";
  const readyMissing =
    "no row marks a pull request already ready when the rows begin, so a ready wait already open then can be missing: no pickup is judged clear (study the needs alone to judge pickups clear)";
  if (scope === "review") {
    if (study.needHistoryMs === null)
      return `  no row names a release that logs needs, so needs are not observed at all; ${readyMissing}`;
    return `  need rows begin ${at(study.needHistoryMs)}; ${readyMissing}`;
  }
  if (study.needHistoryMs === null)
    return "  no row names a release that logs needs, so needs are not observed at all";
  const begins = `need rows begin ${at(study.needHistoryMs)}`;
  return study.startKnown
    ? `  ${begins}; the rows reach back before then, so no need open then is missing`
    : `  ${begins}; the rows do not reach back before then, so a need already open then that never closed is missing: no pickup is judged clear (give the earlier log)`;
}

function coverageLines(study: Study, scope: Scope): string[] {
  const m = study.total.measures;
  const cov = m.coverage;
  return [
    "",
    "Coverage (all repositories)",
    `  observed ${share(cov.share)} of the window (${cov.status}); ${plural(cov.gaps.length, "stretch", "stretches")} not observed${cov.gaps.length > 0 ? ":" : ""}`,
    ...gapLines(cov),
    startLine(study, scope),
    `  ready waits come from drives that ended ready and ready notices; ${plural(m.unseenMerges, "merge shows", "merges show")} no ready wait and count in the upper bound only`,
    `  ready pull requests with no end seen and nothing to say they still wait: ${count(m.endsUnseen.count)}${m.endsUnseen.oldestMs === null ? "" : ` (the oldest began ${span(m.endsUnseen.oldestMs)} before the end)`}; they count in the upper bound only, and forge facts settle them`,
    `  ends timed by a follow-up's or re-drive's start, so the merge or the loss came earlier: ${count(m.endsBounded)}; waits whose start is bounded, not seen: ${count(m.startsBounded)}`,
    `  failure notices: ${count(study.failures.length)}; reopened needs joined into one wait: ${count(m.reopens)}`,
  ];
}

function causeLines(rows: readonly CauseRow[]): string[] {
  return table(
    [
      "cause",
      "act",
      "waits",
      "hours in window",
      "cleared by",
      "ended",
      "open at end",
      "oldest open",
    ],
    rows
      .slice(0, LISTED)
      .map((r) => [
        r.cause,
        r.act,
        count(r.waits),
        hours(r.waitMs),
        clearedText(r.clearedBy),
        spreadText(r.ended),
        count(r.open),
        maybe(r.oldestOpenMs),
      ]),
  );
}

function clearedText(by: Partial<Record<ClosedBy, number>>): string {
  const entries = Object.entries(by).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0));
  return entries.length === 0
    ? "none"
    : entries.map(([who, n]) => `${who} ${count(n ?? 0)}`).join(", ");
}

function waitingLines(t: Totals): string[] {
  const m = t.measures;
  const oldest = m.oldestAtEnd;
  const lost = m.lost.map(
    (r) =>
      `${r.cause} ${count(r.count)} (ready ${hours(r.readyMs)} before; re-drives ${hours(r.redriveMs)})`,
  );
  return [
    "",
    "Waiting on a person (all repositories)",
    `  depth          observed: start ${m.observed.atStart}, end ${m.observed.atEnd}, peak ${m.observed.peak}, mean ${m.observed.mean.toFixed(1)}; upper bound: start ${m.upper.atStart}, end ${m.upper.atEnd}, peak ${m.upper.peak}`,
    `  oldest open    ${oldest === null ? "none" : `${span(oldest.ageMs)} (${oldest.work}, ${oldest.cause})${oldest.mayBeOlder ? "; it may be older" : ""}`}`,
    `  waiting        ${count(m.alreadyWaiting)} already at the start, ${count(m.unfinished)} still at the end, ${hours(m.waitMs)} inside the window`,
    `  arrived        ${count(m.arrivals)} (${(m.arrivals / m.days).toFixed(1)} a day); cleared ${count(m.clearances)} (${(m.clearances / m.days).toFixed(1)} a day); over the last ${m.recentDays.toFixed(1)} days: arrived ${count(m.recentArrivals)} (${(m.recentArrivals / Math.max(m.recentDays, 1 / 24)).toFixed(1)} a day), cleared ${count(m.recentClearances)} (${(m.recentClearances / Math.max(m.recentDays, 1 / 24)).toFixed(1)} a day)`,
    `  cleared by     ${clearedText(t.measures.clearedBy)}`,
    `  ended waits    ${spreadText(m.ended)}`,
    ...causeLines(m.byCause),
    `  readiness lost ${lost.length === 0 ? "none" : lost.join("; ")}`,
    `  operations needs, not counted: ${m.operations.length === 0 ? "none" : m.operations.map((r) => `${r.cause} ${count(r.waits)} (${hours(r.waitMs)})`).join(", ")}`,
  ];
}

function workLines(t: Totals): string[] {
  const w = t.work;
  const f = t.feedback;
  const perMerged =
    w.merged === 0
      ? "no merged pull request to divide by"
      : `${hours(t.measures.waitMs / w.merged)} of review wait per merged pull request`;
  return [
    `  self-clearing  delegated merges ${count(w.delegatedMerges)}; ${effortText("serialized holds", w.holds)}; ${effortText("drives", w.drives)}; ${effortText("follow-ups", w.followups)}; ${effortText("steward runs", w.steward)}; ${effortText("pickups", w.pickups)}; waits for checks fall inside drives, which the log times as a whole`,
    `  completed      ${plural(w.merged, "merged pull request", "merged pull requests")}; ${perMerged}`,
    `  first actionable feedback: parks answered ${spreadText(f.parkAnswers)}; decided provisionally ${count(f.parkProvisional)}, resolved on the forge ${count(f.parkResolvedOnForge)}, gone with no receipt ${count(f.parkRemoved)}; needs a person settled ${spreadText(f.personSettled)}; ready pull requests merged ${spreadText(f.merges)}; ${f.recordedShare === null ? "no review wait ended" : `${share(f.recordedShare)} of ended review waits name a person's act or a merge as their end`}`,
  ];
}

function queueLines(study: Study): string[] {
  if (study.queues.length < 2) return [];
  const busy = study.queues.filter(
    (q) =>
      q.measures.coverage.status === "unknown" ||
      q.measures.byCause.length > 0 ||
      q.replay.judged.length > 0,
  );
  const idle = study.queues.length - busy.length;
  return [
    "",
    "Per queue",
    ...(idle === 0
      ? []
      : [
          `  ${plural(idle, "queue", "queues")} with no wait and no new pickup in the window not listed`,
        ]),
    ...busy.map((q) => {
      const m = q.measures;
      if (m.coverage.status === "unknown")
        return `  ${m.queue}: not observed in the window; its queue is unknown`;
      const s = q.replay.judged;
      const n = (v: string) => s.filter((j) => j.verdict === v).length;
      return `  ${m.queue}: observed ${share(m.coverage.share)}; depth ${m.observed.atStart} to ${m.observed.atEnd} (peak ${m.observed.peak}); oldest ${m.oldestAtEnd === null ? "none" : span(m.oldestAtEnd.ageMs)}; wait ${hours(m.waitMs)}; merged ${count(q.work.merged)}; new pickups: wait ${n("wait")}, start ${n("start")}, unknown ${n("unknown")}, released ${n("released")}`;
    }),
  ];
}

function comparisonLines(study: Study): string[] {
  const c = study.comparison;
  if (c === null)
    return ["", "Comparison: no baseline window given (--baseline)"];
  return [
    "",
    `Comparison with ${at(c.baseline.fromMs)} to ${at(c.baseline.toMs)}`,
    c.withheld === null
      ? "  the windows are comparable; the figures still decide nothing on their own"
      : `  withheld: ${c.withheld}; the figures are shown, no conclusion follows`,
    ...table(
      ["measure", "window", "baseline"],
      c.rows.map((r) => [r.label, figure(r.window), figure(r.baseline)]),
    ),
  ];
}

function judgedLine(j: Judged): string {
  const most =
    j.waitMostMs === null
      ? "no lift seen in the window"
      : `at most ${hours(j.waitMostMs)}`;
  return `    ${at(j.pickup.ms)} ${j.pickup.repo} ${j.pickup.target}: at least ${hours(j.waitLeastMs ?? 0)}, ${most}`;
}

function releasedLine(j: Judged): string {
  return `    ${at(j.pickup.ms)} ${j.pickup.repo} ${j.pickup.target}: released by a person`;
}

function replayLines(study: Study): string[] {
  const r = study.replay;
  const judged = study.queues.flatMap((q) => q.replay.judged);
  const held = judged.filter((j) => j.verdict === "wait");
  const released = judged.filter((j) => j.verdict === "released");
  const preserved = study.queues.map((q) => q.replay.preservedWhileHeld);
  const kinds = Object.keys(
    preserved[0] ?? {},
  ) as (keyof (typeof preserved)[number])[];
  const totals = kinds.map(
    (k) => `${k} ${count(preserved.reduce((sum, p) => sum + p[k], 0))}`,
  );
  return [
    "",
    "Replay of the rule",
    `  new pickups ${count(r.pickups)}: would start ${count(r.start)}, would wait ${count(r.wait)}, unknown ${count(r.unknown)}, released by a person ${count(r.released)}`,
    `  holds: ${plural(r.holds, "stretch", "stretches")}, ${hours(r.holdMs)} in all (added over queues); unknown ${hours(r.unknownMs)}`,
    `  would have waited: at least ${hours(r.waitedLeastMs)} in all, each held pickup until its hold lifts; this is a delay, not time saved`,
    `  never judged, and carried on while it held: ${totals.join(", ")}`,
    `  the text lists the first ${LISTED} of each list; --json lists every pickup`,
    ...(held.length === 0
      ? []
      : [
          "  first pickups that would have waited:",
          ...held.slice(0, LISTED).map(judgedLine),
        ]),
    ...(released.length === 0
      ? []
      : [
          "  first pickups a person released:",
          ...released.slice(0, LISTED).map(releasedLine),
        ]),
  ];
}

function sensitivityLines(study: Study): string[] {
  const row = (s: ReplaySummary) => [
    count(s.rule.holdDepth),
    hours(s.rule.holdAgeMs),
    count(s.rule.resumeDepth),
    count(s.wait),
    count(s.start),
    count(s.unknown),
    count(s.released),
    count(s.holds),
    hours(s.holdMs),
    hours(s.waitedLeastMs),
  ];
  return [
    "",
    "Sensitivity: the same replay under other thresholds",
    ...table(
      [
        "hold at",
        "age",
        "resume at",
        "wait",
        "start",
        "unknown",
        "released",
        "holds",
        "hold time",
        "waited at least",
      ],
      study.sensitivity.map(row),
    ),
  ];
}

/** A window the rows never observed: its queue is unknown, not empty. */
const UNOBSERVED = [
  "",
  "Waiting on a person (all repositories)",
  "  unknown: the rows observe none of the window, so its queue is unknown, not empty; no figure is shown",
];

const CANNOT = [
  "It replays the queue that followed the starts that really happened. Holding a start would have changed what came after it, so it cannot show time saved, a shorter queue or a faster merge.",
  "Unknown means the rows cannot tell. It is never read as an empty queue, and a pickup in an unknown stretch is never counted as clear.",
  "A wait the log never shows is not counted: a pull request ready before the rows begin that never shows again, or one closed unmerged with no forge fact.",
  "Who settled a need is what its close row says; `facts` means its facts changed, which a person outside Jig or the work moving on can both cause.",
  "Demonstrations show the rule on queues built to a known shape; only observations say anything about a line.",
];

/** The study as text. */
export function report(
  study: Study,
  options: StudyOptions,
  source: ReportSource,
  elapsedMs: number,
): string {
  return [
    ...header(study, options, source),
    ...PROTOCOL,
    ...coverageLines(study, options.scope),
    ...(study.total.measures.coverage.status === "unknown"
      ? UNOBSERVED
      : [...waitingLines(study.total), ...workLines(study.total)]),
    ...queueLines(study),
    ...comparisonLines(study),
    ...replayLines(study),
    ...sensitivityLines(study),
    "",
    "What this cannot claim",
    ...CANNOT.map((line) => `  - ${line}`),
    "  The study's protocol (decision owner, baseline, windows and the criteria for acting) is design/review-capacity-study.md.",
    "",
    `Elapsed ${(elapsedMs / 1000).toFixed(1)} s; outbound calls: none.`,
  ].join("\n");
}
