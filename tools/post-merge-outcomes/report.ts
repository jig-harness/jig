/**
 * The text report. It opens with what it is (a demonstration or an
 * observation), prints the protocol and its digest, every rate as a count over
 * its denominator with two bounds and coverage, the attribute comparisons,
 * the seeded audit sheet with its groups hidden, and what it cannot claim.
 */
import { isoFromMs, parseMs } from "../../plugin/shared/time.ts";
import type {
  AttributeComparison,
  BandRates,
  OutcomeId,
  Reading,
  Unmatched,
  UnmatchedStatement,
} from "./analysis.ts";
import { OUTCOMES } from "./analysis.ts";
import type { Audit, Precision } from "./audit.ts";
import {
  ATTRIBUTE_KEYS,
  type MergeMapping,
  type RepairOriginConflict,
} from "./model.ts";
import type { Protocol } from "./protocol.ts";

export type Source =
  | { kind: "demonstration"; label: string }
  | { kind: "observation"; label: string };

/** Origin disclosure among fix commits in the report's scored date range. */
export interface RepairOriginCoverage {
  total: number;
  change: number;
  none: number;
  unknown: number;
  missing: number;
  malformed: number;
  namedShare: number | null;
  unknownShare: number | null;
  missingShare: number | null;
}

export interface RepairOriginSummary {
  repairOrigins: RepairOriginCoverage;
  repairOriginConflicts: Array<RepairOriginConflict & { commit: string }>;
  repairOriginIssues: Array<{ commit: string; detail: string }>;
  repairOriginGaps: Array<{
    commit: string;
    subject: string;
    status: "missing" | "malformed";
  }>;
}

export interface StudyResult extends RepairOriginSummary {
  source: Source;
  repository: string;
  branch: string;
  cut: string;
  protocol: Protocol;
  digest: string;
  changes: number;
  adjudication: "unadjudicated";
  mappings: Record<MergeMapping, number>;
  readings: Omit<Reading, "pairs">[];
  unmatched: Unmatched;
  evidenceUnmatched: string[];
  evidenceAmbiguous: { id: string; count: number }[];
  audit: Audit;
}

/** Escape control and formatting characters at the text output boundary. */
export function sanitizeText(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code === 0x09) out += "\\t";
    else if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f))
      out += `\\x${code.toString(16).padStart(2, "0")}`;
    else if (
      code === 0x2028 ||
      code === 0x2029 ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    )
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += value[i] as string;
  }
  return out;
}

/**
 * Format a proportion as a percentage, preserving exact endpoints (`0%` and
 * `100%` only when exact) and retaining up to two decimal places.
 */
export function pct(x: number): string {
  if (x === 0) return "0%";
  if (x === 1) return "100%";
  if (x > 0 && x < 0.0001) return "<0.01%";
  if (x < 1 && x > 0.9999) return ">99.99%";
  const rounded = Math.round(x * 10_000) / 100;
  return `${rounded}%`;
}

function thresholdPct(x: number): string {
  if (x === 0) return "0%";
  if (x === 1) return "100%";
  const scaled = Number((x * 100).toPrecision(12));
  return `${scaled}%`;
}

const day = (ms: number) => isoFromMs(ms).slice(0, 10);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const safeJoin = (items: readonly string[], sep: string) =>
  items.map(sanitizeText).join(sep);

function protocolLines(p: Protocol, digestValue: string): string[] {
  return [
    `Protocol ${sanitizeText(digestValue)}, declared before scoring (the digest changes if any value does):`,
    `  follow-up window ${p.windowDays} days, second reading ${p.secondWindowDays} days; size bands: small up to ${p.sizeBands.smallMaxLines} lines, medium up to ${p.sizeBands.mediumMaxLines}, large above`,
    `  candidate repair: at least ${p.candidate.minLines} lines and ${thresholdPct(p.candidate.minShare)} of the later change, within ${p.candidate.withinDays} days`,
    `  repair types (declared commit type): ${safeJoin(p.repairTypes, ", ")}; fallback when no commit type: titles /${safeJoin(p.repairTitlePatterns, "/")}/, labels ${safeJoin(p.repairLabels, ", ")}`,
    `  mechanical (left out of tracing and repairs): types ${safeJoin(p.mechanical.commitTypes, ", ")}; titles /${safeJoin(p.mechanical.titlePatterns, "/")}/`,
    `  left out paths: ${safeJoin(p.leftOutPaths, ", ")}`,
    `  audit seed ${p.audit.seed}: flagged ${p.audit.flagged}, loosely flagged ${p.audit.looselyFlagged}, unflagged ${p.audit.unflagged}`,
  ];
}

function originCoverageText(coverage: RepairOriginCoverage): string {
  const {
    total,
    change,
    unknown,
    missing,
    namedShare,
    unknownShare,
    missingShare,
  } = coverage;
  const share = (count: number, value: number | null) =>
    `${count}/${total}${value === null ? "" : ` (${pct(value)})`}`;
  return `fix origins in study: unknown ${share(unknown, unknownShare)}, missing ${share(missing, missingShare)}, named ${share(change, namedShare)}${total === 0 ? " (no fixes)" : ""}`;
}

function originLines({
  repairOrigins,
  repairOriginGaps,
  repairOriginIssues,
  repairOriginConflicts,
}: RepairOriginSummary): string[] {
  const { change, none, malformed } = repairOrigins;
  const lines = [
    `Fix origin statements: ${change} named, ${none} none, ${malformed} malformed; ${originCoverageText(repairOrigins)}.`,
  ];
  if (repairOriginIssues.length > 0)
    lines.push(
      "",
      "Unusable repair statements:",
      ...repairOriginIssues.map(
        ({ commit, detail }) => `  ${commit} ${sanitizeText(detail)}`,
      ),
    );
  if (repairOriginConflicts.length > 0)
    lines.push(
      "",
      "Conflicting repair statements:",
      ...repairOriginConflicts.map(
        ({ commit, kept, passedOver }) =>
          `  ${commit} Kept ${sanitizeText(kept)} over ${sanitizeText(passedOver)}.`,
      ),
    );
  if (repairOriginGaps.length === 0) return lines;
  lines.push(
    "",
    "Landed fixes that need a statement:",
    ...repairOriginGaps.map(
      ({ commit, subject, status }) =>
        `  ${commit} ${sanitizeText(subject)} (${status === "missing" ? "missing" : "unusable"})`,
    ),
    "",
    "Open a follow-up pull request to the same branch with a chore: title and a tracked change.",
    "Choose Squash and merge. Put these lines in a separate paragraph at the end of the final commit message before confirming.",
    "  Repair-Origin-For: <full commit ID above>",
    "  Repair-Origin: unknown",
    "Use `none` if no change caused the defect, or name the change and how you found it, for example `#123 (base probe)`.",
  );
  return lines;
}

export function repairOriginReport(
  result: RepairOriginSummary &
    Pick<StudyResult, "repository" | "branch" | "cut">,
): string {
  return [
    `Landed repair origins for ${sanitizeText(result.repository)} on ${sanitizeText(result.branch)} through ${sanitizeText(result.cut)}.`,
    ...originLines(result),
  ].join("\n");
}

function rateText(
  rates: BandRates["rates"],
  id: OutcomeId,
  origins: string,
): string {
  const r = rates[id];
  if (r.den === 0) return "0 of 0 over (no changes); " + origins;
  const known = r.den - r.open - r.unknown;
  return `${r.over} of ${r.den} over; bounds ${pct(r.low)} to ${pct(r.high)} (open ${r.open}, unknown ${r.unknown}); coverage ${pct(r.coverage)} (${known}/${r.den} known); ${origins}`;
}

function bandLines(band: BandRates, origins: string): string[] {
  const name = band.band === "all" ? "all bands" : band.band;
  const count = band.den === 0 ? "no changes" : plural(band.den, "change");
  const lines = [`  ${name}: ${count}`];
  if (band.den === 0 && band.band !== "all") return lines;
  for (const outcome of OUTCOMES) {
    const tag = outcome.candidate ? " [unadjudicated]" : "";
    lines.push(
      `    ${outcome.label}${tag}: ${rateText(band.rates, outcome.id, origins)}`,
    );
  }
  if (band.revisionSharesEligible > 0) {
    const med =
      band.revisionMedianShare === null ? "-" : pct(band.revisionMedianShare);
    lines.push(
      `    share of a change's lines touched by any later revision: median ${med} over ${band.revisionSharesCollected} of ${band.revisionSharesEligible} eligible closed changes with added lines (coverage ${pct(band.revisionShareCoverage)}); ${origins}`,
    );
  }
  return lines;
}

function attributeRowLabel(row: AttributeComparison): string {
  if (row.missing) return "unknown";
  if (row.value === "unknown") return '"unknown" (observed)';
  return sanitizeText(row.value);
}

function attributeLines(
  rows: readonly AttributeComparison[],
  origins: string,
): string[] {
  const knownAttrs = new Set(
    rows.filter((row) => !row.missing).map((row) => row.attribute),
  );
  if (knownAttrs.size === 0)
    return [
      "Attribute comparisons: no attribute evidence supplied; every attribute is unknown, never zero.",
    ];
  const lines = [
    "Attribute comparisons (within one size band; candidate repairs unadjudicated):",
  ];
  for (const attr of knownAttrs) {
    lines.push(`  ${attr}:`);
    for (const row of rows.filter((r) => r.attribute === attr)) {
      lines.push(
        `    ${row.band} / ${attributeRowLabel(row)}: ${rateText(row.rates, "candidate-type", origins)}; fallback: ${rateText(row.rates, "candidate-fallback", origins)}`,
      );
    }
  }
  const omitted = ATTRIBUTE_KEYS.filter((key) => !knownAttrs.has(key));
  if (omitted.length > 0)
    lines.push(
      `  Attributes not supplied by evidence are unknown for every change: ${omitted.join(", ")}.`,
    );
  return lines;
}

function formatStatementIssue(kind: string, item: UnmatchedStatement): string {
  const who = sanitizeText(item.change);
  const target = sanitizeText(item.target);
  if (item.reason === "ambiguous")
    return `  Ambiguous ${kind} ${who} names ${target} (matches multiple changes): counted as ordinary work.`;
  return `  Unmatched ${kind} ${who} names ${target}: counted as ordinary work.`;
}

function unmatchedLines(
  unmatched: Unmatched,
  evidenceUnmatched: readonly string[],
  evidenceAmbiguous: readonly { id: string; count: number }[],
): string[] {
  return [
    ...unmatched.reverts.map((x) => formatStatementIssue("stated revert", x)),
    ...unmatched.repairs.map((x) => formatStatementIssue("stated repair", x)),
    ...unmatched.plannedFollowUps.map((x) =>
      formatStatementIssue("planned follow-up", x),
    ),
    ...evidenceUnmatched.map(
      (id) =>
        `  Evidence for ${sanitizeText(id)} matches no change in this history.`,
    ),
    ...evidenceAmbiguous.map(
      (entry) =>
        `  Evidence for ${sanitizeText(entry.id)} matches ${entry.count} changes (ambiguous; key by commit sha).`,
    ),
  ];
}

function auditLines(audit: Audit, origins: string): string[] {
  const { sheet, precision } = audit;
  const lines = [
    `Audit sheet ${sanitizeText(sheet.sheetId)} (seeded with ${sheet.seed}; the group each row belongs to is hidden):`,
    `  selected: flagged ${sheet.samples.flagged.selected} of ${sheet.samples.flagged.available} available, loosely flagged ${sheet.samples["loosely-flagged"].selected} of ${sheet.samples["loosely-flagged"].available}, unflagged controls ${sheet.samples.unflagged.selected} of ${sheet.samples.unflagged.available}`,
  ];
  for (const row of sheet.rows)
    lines.push(
      `  ${sanitizeText(row.row)}  pair ${sanitizeText(row.pairId)}  base ${sanitizeText(row.baseId)} (${sanitizeText(row.baseCommit.slice(0, 12))})  later ${sanitizeText(row.laterId)} (${sanitizeText(row.laterCommit.slice(0, 12))})  grade: __`,
    );
  if (sheet.rows.length === 0) lines.push("  no rows selected");
  lines.push(precisionLine(precision, origins));
  return lines;
}

function precisionLine(p: Precision, origins: string): string {
  if (p.flaggedGraded === 0)
    return `  Precision: not yet graded (${plural(p.flaggedSelected, "flagged row")} ${p.flaggedSelected === 1 ? "awaits" : "await"} grading).`;
  const share = p.share === null ? "-" : pct(p.share);
  const left = p.flaggedSelected - p.flaggedGraded;
  return `  Flagged precision: ${p.flaggedRealDefects} of ${p.flaggedGraded} graded rows were real defects (${share}); ${plural(left, "flagged row")} still ungraded; ${origins}.`;
}

function reportHeader(result: StudyResult): string {
  if (result.source.kind === "demonstration")
    return `Post-merge outcomes study: a demonstration on synthetic history (${sanitizeText(result.source.label)}), not an observation of any repository.`;
  return `Post-merge outcomes study: an observation of ${sanitizeText(result.repository)} on ${sanitizeText(result.branch)} to ${day(parseMs(result.cut))}.`;
}

export function report(result: StudyResult): string {
  const {
    source,
    protocol,
    digest: digestValue,
    mappings,
    repairOrigins,
  } = result;
  const origins = originCoverageText(repairOrigins);
  const lines = [
    reportHeader(result),
    "Candidate rates are unadjudicated: a candidate repair is a lead to check, not a verdict.",
    `Changes: ${result.changes} (all first-parent branch units); merge mappings: squash ${mappings.squash}, merge commit ${mappings.merge}, rebase ${mappings.rebase}, direct ${mappings.direct}.`,
    ...originLines(result),
  ];
  for (const reading of result.readings) {
    lines.push(
      "",
      `Follow-up window ${reading.windowDays} days:`,
      ...reading.bands.flatMap((band) => bandLines(band, origins)),
      ...bandLines(reading.overall, origins),
      ...attributeLines(reading.attributes, origins),
    );
  }
  const extra = unmatchedLines(
    result.unmatched,
    result.evidenceUnmatched,
    result.evidenceAmbiguous,
  );
  if (extra.length > 0) lines.push("", "Unmatched statements:", ...extra);
  lines.push("", ...auditLines(result.audit, origins));
  lines.push("", ...protocolLines(protocol, digestValue));
  lines.push(
    "",
    "What this cannot claim:",
    "  - A candidate is a lead, not a verdict; candidate rates are unadjudicated until the audit sheet is graded.",
    "  - A window still open at the cut is open, not clean; open and unknown work sits in both bounds and outside coverage.",
    "  - A missing attribute or uncollected line field is unknown, never zero.",
    "  - Paths declared derived, generated, vendored or lock files, whitespace-only edits, pure renames and mechanical later changes are left out of revisions and repairs.",
    "  - The study reads local files and the local git history only; it writes nothing, calls nothing and changes no policy; a person decides.",
    ...(source.kind === "demonstration"
      ? [
          "  - Synthetic history shows how the rules behave and says nothing about any repository.",
        ]
      : []),
  );
  return lines.join("\n");
}

export { day, plural };
