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
} from "./analysis.ts";
import { OUTCOMES } from "./analysis.ts";
import type { Audit, Precision } from "./audit.ts";
import type { Protocol } from "./protocol.ts";

export type Source =
  | { kind: "demonstration"; label: string }
  | { kind: "observation"; label: string };

export interface StudyResult {
  source: Source;
  repository: string;
  branch: string;
  cut: string;
  protocol: Protocol;
  digest: string;
  changes: number;
  adjudication: "unadjudicated";
  mappings: Record<"squash" | "merge" | "rebase", number>;
  readings: Omit<Reading, "pairs">[];
  unmatched: Unmatched;
  evidenceUnmatched: string[];
  audit: Audit;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const day = (ms: number) => isoFromMs(ms).slice(0, 10);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function protocolLines(p: Protocol, digestValue: string): string[] {
  return [
    `Protocol ${digestValue}, declared before scoring (the digest changes if any value does):`,
    `  follow-up window ${p.windowDays} days, second reading ${p.secondWindowDays} days; size bands: small up to ${p.sizeBands.smallMaxLines} lines, medium up to ${p.sizeBands.mediumMaxLines}, large above`,
    `  candidate repair: at least ${p.candidate.minLines} lines and ${pct(p.candidate.minShare)} of the later change, within ${p.candidate.withinDays} days`,
    `  repair types (declared commit type): ${p.repairTypes.join(", ")}; fallback when no commit type: titles /${p.repairTitlePatterns.join("/")}/, labels ${p.repairLabels.join(", ")}`,
    `  mechanical (left out of tracing and repairs): types ${p.mechanical.commitTypes.join(", ")}; titles /${p.mechanical.titlePatterns.join("/")}/`,
    `  left out paths: ${p.leftOutPaths.join(", ")}`,
    `  audit seed ${p.audit.seed}: flagged ${p.audit.flagged}, loosely flagged ${p.audit.looselyFlagged}, unflagged ${p.audit.unflagged}`,
  ];
}

const rateText = (rates: BandRates["rates"], id: OutcomeId): string => {
  const r = rates[id];
  if (r.den === 0) return "0 of 0 over (no changes)";
  return `${r.over} of ${r.den} over; bounds ${pct(r.low)} to ${pct(r.high)} (open ${r.open}, unknown ${r.unknown}); coverage ${pct(r.coverage)}`;
};

function bandLines(band: BandRates): string[] {
  const name = band.band === "all" ? "all bands" : band.band;
  if (band.den === 0) return [`  ${name}: no changes`];
  const lines = [`  ${name}: ${plural(band.den, "change")}`];
  for (const outcome of OUTCOMES) {
    const tag = outcome.candidate ? " [unadjudicated]" : "";
    lines.push(
      `    ${outcome.label}${tag}: ${rateText(band.rates, outcome.id)}`,
    );
  }
  if (band.revisionSharesCollected > 0)
    lines.push(
      `    share of a change's lines touched by any later revision: median ${band.revisionMedianShare === null ? "-" : pct(band.revisionMedianShare)} over ${band.revisionSharesCollected} closed changes with lines collected`,
    );
  return lines;
}

function attributeLines(rows: readonly AttributeComparison[]): string[] {
  const knownAttrs = new Set(
    rows.filter((row) => row.value !== "unknown").map((row) => row.attribute),
  );
  if (knownAttrs.size === 0)
    return [
      "Attribute comparisons: no attribute evidence supplied; every attribute is unknown, never zero.",
    ];
  const lines = [
    "Attribute comparisons (within one size band; candidate repair by declared commit type, unadjudicated):",
  ];
  const attrs = [...knownAttrs] as AttributeComparison["attribute"][];
  for (const attr of attrs) {
    lines.push(`  ${attr}:`);
    for (const row of rows.filter((r) => r.attribute === attr)) {
      const rate = row.rates["candidate-type"];
      const fallback = row.rates["candidate-fallback"];
      const fb =
        fallback.over > 0
          ? `; fallback ${fallback.over} of ${fallback.den} over`
          : "";
      lines.push(
        `    ${row.band} / ${row.value}: ${rate.over} of ${row.den} over; bounds ${pct(rate.low)} to ${pct(rate.high)} (open ${rate.open}, unknown ${rate.unknown}); coverage ${pct(rate.coverage)}${fb}`,
      );
    }
  }
  const omitted = [
    "kindOfWork",
    "reviewRounds",
    "reviewConverged",
    "checksState",
    "model",
    "account",
    "mergedBy",
  ].filter((key) => !knownAttrs.has(key as AttributeComparison["attribute"]));
  if (omitted.length > 0)
    lines.push(
      `  Attributes not supplied by evidence are unknown for every change: ${omitted.join(", ")}.`,
    );
  return lines;
}

function unmatchedLines(
  unmatched: Unmatched,
  evidenceUnmatched: readonly string[],
): string[] {
  return [
    ...unmatched.reverts.map(
      (x) =>
        `  Unmatched stated revert ${x.change} names ${x.target}: counted as ordinary work.`,
    ),
    ...unmatched.repairs.map(
      (x) =>
        `  Unmatched stated repair ${x.change} names ${x.target}: counted as ordinary work.`,
    ),
    ...unmatched.plannedFollowUps.map(
      (x) =>
        `  Unmatched planned follow-up ${x.change} names ${x.target}: counted as ordinary work.`,
    ),
    ...evidenceUnmatched.map(
      (id) => `  Evidence for ${id} matches no change in this history.`,
    ),
  ];
}

function auditLines(audit: Audit): string[] {
  const { sheet, precision } = audit;
  const lines = [
    `Audit sheet (seeded with ${sheet.seed}; the group each row belongs to is hidden):`,
    `  selected: flagged ${sheet.samples.flagged.selected} of ${sheet.samples.flagged.available} available, loosely flagged ${sheet.samples["loosely-flagged"].selected} of ${sheet.samples["loosely-flagged"].available}, unflagged controls ${sheet.samples.unflagged.selected} of ${sheet.samples.unflagged.available}`,
  ];
  for (const row of sheet.rows)
    lines.push(
      `  ${row.row}  base ${row.baseId}  later ${row.laterId}  lines ${row.linesTouched}  share ${pct(row.shareOfLaterChange)}  days ${Math.round(row.daysAfterMerge * 10) / 10}  commit type ${row.laterCommitType ?? "unknown"}  grade: __`,
    );
  if (sheet.rows.length === 0) lines.push("  no rows selected");
  lines.push(precisionLine(precision));
  return lines;
}

function precisionLine(p: Precision): string {
  if (p.flaggedGraded === 0)
    return `  Precision: not yet graded (${plural(p.flaggedSelected, "flagged row")} ${p.flaggedSelected === 1 ? "awaits" : "await"} grading).`;
  const share = p.share === null ? "-" : pct(p.share);
  const left = p.flaggedSelected - p.flaggedGraded;
  return `  Flagged precision: ${p.flaggedRealDefects} of ${p.flaggedGraded} graded rows were real defects (${share}); ${plural(left, "flagged row")} still ungraded.`;
}

export function report(result: StudyResult): string {
  const { source, protocol, digest: digestValue } = result;
  const mappings = result.mappings;
  const header =
    source.kind === "demonstration"
      ? `Post-merge outcomes study: a demonstration on synthetic history (${source.label}), not an observation of any repository.`
      : `Post-merge outcomes study: an observation of ${result.repository} on ${result.branch} to ${day(parseMs(result.cut))}.`;
  const lines = [
    header,
    `Candidate rates are unadjudicated: a candidate repair is a lead to check, not a verdict.`,
    `Changes: ${result.changes}; merge mappings: squash ${mappings.squash}, merge commit ${mappings.merge}, rebase ${mappings.rebase}.`,
  ];
  for (const reading of result.readings) {
    lines.push(
      "",
      `Follow-up window ${reading.windowDays} days:`,
      ...reading.bands.flatMap((band) => bandLines(band)),
      ...bandLines(reading.overall),
      ...attributeLines(reading.attributes),
    );
  }
  const extra = unmatchedLines(result.unmatched, result.evidenceUnmatched);
  if (extra.length > 0) lines.push("", "Unmatched statements:", ...extra);
  lines.push("", ...auditLines(result.audit));
  lines.push("", ...protocolLines(protocol, digestValue));
  lines.push(
    "",
    "What this cannot claim:",
    "  - A candidate is a lead, not a verdict; candidate rates are unadjudicated until the audit sheet is graded.",
    "  - A window still open at the cut is open, not clean; open and unknown work sits in both bounds and outside coverage.",
    "  - A missing attribute or uncollected line field is unknown, never zero.",
    "  - Paths declared derived, generated, vendored or lock files, whitespace-only changes, renames and mechanical later changes are left out.",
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
