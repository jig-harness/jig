/**
 * Text and JSON reports for the pre-PR simplification and fresh-reader
 * comprehension study. Reports baseline, coverage, controls, missing
 * evidence, model-proxy vs measured human comprehension (never pooled),
 * time/model cost, and decision criteria.
 */
import type { Sample } from "./cases.ts";
import type { ReaderExplanation, SimplificationFinding } from "./findings.ts";
import type {
  ArmSimplificationTally,
  Attempt,
  GradedStudy,
  ReaderKindComprehension,
} from "./grade.ts";
import type {
  CasePackets,
  PacketOptions,
  SelfReviewLensView,
} from "./packet.ts";
import type { GradingPacket } from "./shuffle.ts";

export interface ReportInput {
  kind: "observation" | "demonstration";
  label: string;
  sample: Sample;
  packets: readonly CasePackets[];
  lensViews: readonly SelfReviewLensView[];
  findings: readonly SimplificationFinding[];
  findingProblems: readonly string[];
  explanations: readonly ReaderExplanation[];
  explanationProblems: readonly string[];
  gradingPacket: GradingPacket;
  graded: GradedStudy;
  attempts: readonly Attempt[];
  options: PacketOptions;
}

const LISTED = 10;

const fmt = (n: number) => n.toLocaleString("en-US");
const costText = (value: number) => value.toFixed(4);
const withinText = (ok: boolean) => (ok ? "within" : "exceeded");

function listLimited(items: readonly string[], heading: string): string[] {
  if (items.length === 0) return [];
  const shown = items.slice(0, LISTED).map((line) => `  ${line}`);
  const more =
    items.length > LISTED
      ? [`  and ${fmt(items.length - LISTED)} more (--json lists all)`]
      : [];
  return [`${heading} (${fmt(items.length)})`, ...shown, ...more];
}

function tallyBlock(title: string, tally: ArmSimplificationTally): string[] {
  return [
    `${title} (${fmt(tally.pairedCases)} complete cases, ${fmt(tally.entries)} graded entries)`,
    `  valid simplifications: ordinary ${fmt(tally.validOrdinary)}, self-review ${fmt(tally.validSelfReview)} (additions ${fmt(tally.validAdditions)}, lost ${fmt(tally.validLost)}, retained ${fmt(tally.retained)})`,
    `  lost guarantees (rejected shortcuts): ordinary ${fmt(tally.lostGuaranteesOrdinary)}, self-review ${fmt(tally.lostGuaranteesSelfReview)}`,
    `  false alarms (incl. style-only / shorter-diff-only): ordinary ${fmt(tally.falseAlarmsOrdinary)}, self-review ${fmt(tally.falseAlarmsSelfReview)} (introduced ${fmt(tally.falseAlarmsIntroduced)}, avoided ${fmt(tally.falseAlarmsAvoided)})`,
    `  incomplete/unverified findings ${fmt(tally.incompleteOrUnverified)}; unknowns ${fmt(tally.unknown)}`,
  ];
}

function renderVariantLine(
  name: string,
  v: ReaderKindComprehension["baseline"],
): string {
  if (v.answers === 0) return `    ${name}: none`;
  const rate =
    v.errorRate === null ? "n/a" : `${(v.errorRate * 100).toFixed(1)}%`;
  return `    ${name}: ${fmt(v.answers)} checks (${fmt(v.accurate)} accurate, ${fmt(v.errors)} error, ${fmt(v.incomplete)} incomplete, ${fmt(v.unknown)} unknown; error rate ${rate})`;
}

function formatPairedNote(
  paired: ReaderKindComprehension["ordinary"]["paired"],
): string {
  if (paired.pairedKeys === 0) return "unpaired";
  const sign = paired.errorDelta >= 0 ? "+" : "";
  return `matched ${fmt(paired.pairedKeys)} (errors ${paired.baselineErrors.toFixed(2)} -> ${paired.simplifiedErrors.toFixed(2)}, delta ${sign}${paired.errorDelta.toFixed(2)})`;
}

function comprehensionBlock(
  title: string,
  group: ReaderKindComprehension,
): string[] {
  if (group.readers === 0) {
    return [
      `${title}: 0 readers observed (model-proxy results cannot stand in for measured human comprehension)`,
    ];
  }
  return [
    `${title} (${fmt(group.readers)} reader${group.readers === 1 ? "" : "s"})`,
    `  ordinary cases (${formatPairedNote(group.ordinary.paired)})`,
    renderVariantLine("baseline", group.ordinary.baseline),
    renderVariantLine("simplified", group.ordinary.simplified),
    `  controls (${formatPairedNote(group.controls.paired)})`,
    renderVariantLine("baseline", group.controls.baseline),
    renderVariantLine("simplified", group.controls.simplified),
  ];
}

function collectPacketMissing(packets: readonly CasePackets[]): string[] {
  const notes: string[] = [];
  for (const p of packets) {
    for (const m of p.baseline.missing)
      notes.push(`${p.case} [baseline]: ${m}`);
    if (p.simplified !== null) {
      for (const m of p.simplified.missing) {
        notes.push(`${p.case} [simplified]: ${m}`);
      }
    }
  }
  return notes;
}

function sampleAndIsolationLines(input: ReportInput): string[] {
  const source =
    input.kind === "observation"
      ? `observation of frozen changes: ${input.label}`
      : `demonstration on synthetic cases, not an observation: ${input.label}`;
  const s = input.sample.counts;
  const lensSelected = input.lensViews.filter((v) => v.lensSelected).length;
  const lensLabel = input.lensViews[0]
    ? `${input.lensViews[0].lensId}@${input.lensViews[0].lensVersion}`
    : "LENS-001@1";
  const simplifiedCount = input.packets.filter(
    (p) => p.simplified !== null,
  ).length;
  const missingContext = collectPacketMissing(input.packets);
  return [
    "Pre-PR simplification and fresh-reader comprehension study (experimental, advisory, read-only)",
    "Compares ordinary semantic review with an advisory pre-PR simplification lens and tests whether a fresh reader can explain ownership, critical state transitions and failure recovery. No mandatory rewrites, aesthetic scoring, automatic blocking or description accuracy.",
    "",
    `Source      ${source}`,
    `Sample      ${fmt(s.candidates)} candidates; ${fmt(s.included)} matched (${fmt(s.ordinary)} ordinary, ${fmt(s.controls)} controls: redundant-state ${s.byControl["redundant-state"]}, avoidable-abstraction ${s.byControl["avoidable-abstraction"]}, necessary-complexity ${s.byControl["necessary-complexity"]}, style-only ${s.byControl["style-only"]}); ${fmt(s.excluded)} excluded with missing evidence`,
    ...listLimited(
      input.sample.missing.map((m) => `${m.case}: ${m.code}: ${m.detail}`),
      "Missing case evidence",
    ),
    `Review lens ${lensLabel} (advisory WARNING cap via review lens contract): selected on ${fmt(lensSelected)} of ${fmt(input.lensViews.length)} matched cases; fresh-reader comprehension uses a separate whitelisted packet`,
    `Isolation   ${fmt(input.packets.length)} baseline packets + ${fmt(simplifiedCount)} simplified packets (bounded to ${input.options.contextLines} context lines, ${fmt(input.options.contextBytes)} bytes); withheld: rawCaseId, authorNarrative, priorConclusions, issueText, controlKind, guarantees, establishedFacts; ${fmt(missingContext.length)} missing/truncated context notes`,
    ...listLimited(missingContext, "Missing or truncated packet context"),
    ...listLimited(input.findingProblems, "Finding validation problems"),
    ...listLimited(
      input.explanationProblems,
      "Fresh-reader explanation problems",
    ),
  ];
}

function outcomeAndDisclaimerLines(g: GradedStudy): string[] {
  const lines = [
    `Cost/time   ${fmt(g.cost.attempts)} attempts (${fmt(g.cost.failed)} failed, ${fmt(g.cost.retries)} retries); cost ${costText(g.cost.cost)} / ${costText(g.limits.maxCost)} (${withinText(g.checks.costWithin)}); latency ${fmt(g.cost.latencyMs)} ms / ${fmt(g.limits.maxLatencyMs)} ms (${withinText(g.checks.latencyWithin)}); grading ${fmt(g.cost.gradingLatencyMs)} ms`,
    `Outcome     ${g.outcome}`,
    ...g.reasons.map((r) => `  - ${r}`),
  ];
  if (g.humanTrialNote !== null) {
    lines.push(`Human note  ${g.humanTrialNote}`);
  }
  lines.push(
    "",
    "What this cannot claim",
    "  - A synthetic demonstration exercises the harness; only an observation of frozen real changes speaks to a repository.",
    "  - A shorter diff alone never earns credit, and advisory findings never block or mandate rewrites.",
    "  - Model-proxy comprehension is a proxy only and never stands in for measured human comprehension.",
    "  - Description accuracy is out of scope (#3316 owns comparing a change with its author's description).",
  );
  return lines;
}

export function reportText(input: ReportInput): string {
  const g = input.graded;
  const lines: string[] = [
    ...sampleAndIsolationLines(input),
    `Grading     ${fmt(input.gradingPacket.simplifications.length)} shuffled simplification entries and ${fmt(input.gradingPacket.comprehensions.length)} comprehension checks (seed ${input.gradingPacket.seed}, rawCaseId/arm/control/readerKind stripped); ${fmt(g.verdicts.decisive)} decisive (${fmt(g.verdicts.simplificationDecisive)} simp, ${fmt(g.verdicts.comprehensionDecisive)} comp), ${fmt(g.verdicts.unknown)} unknown (${fmt(g.verdicts.simplificationUnknown)} simp, ${fmt(g.verdicts.comprehensionUnknown)} comp), ${fmt(g.verdicts.missing)} missing, ${fmt(g.verdicts.duplicates)} duplicate, ${fmt(g.verdicts.unrecognized)} unrecognized, ${fmt(g.verdicts.ignoredIncomplete)} on incomplete cases`,
    ...listLimited(g.verdicts.missingIds, "Missing verdicts"),
    ...listLimited(g.verdicts.duplicateIds, "Duplicate verdicts"),
    ...listLimited(g.verdicts.unrecognizedIds, "Unrecognized verdict IDs"),
    ...listLimited(
      g.verdicts.contradictions,
      "Refused credits (guarantee or admissibility contradictions)",
    ),
    `Coverage    ${fmt(g.ordinaryComplete)} complete ordinary cases (min ${g.limits.minCompleteOrdinarySample}: ${g.checks.sampleMet ? "met" : "not met"}); ${fmt(g.controlsComplete)} complete controls; ${fmt(g.incomplete.length)} incomplete cases excluded; ${fmt(g.attemptsOnExcluded)} attempts on excluded cases`,
    ...listLimited(
      g.incomplete.map((i) => `${i.case}: ${i.reasons.join("; ")}`),
      "Incomplete cases (excluded from paired counts)",
    ),
    ...tallyBlock("Ordinary cases (decides trial readiness)", g.ordinary),
    ...tallyBlock(
      "Controls (separate calibration, never pooled into ordinary prevalence)",
      g.controls.tally,
    ),
    `Control calibration  positive controls caught ${fmt(g.controls.positiveControlsCaught)}/${fmt(g.controls.positiveControlsPresent)}; negative controls violated ${fmt(g.controls.negativeControlsViolated)}/${fmt(g.controls.negativeControlsPresent)}`,
    "Fresh-reader comprehension (model proxies and measured human comprehension kept apart; ordinary and controls kept apart)",
    ...comprehensionBlock("  Model proxies", g.comprehension.modelProxy),
    ...comprehensionBlock(
      "  Measured human comprehension",
      g.comprehension.human,
    ),
    ...outcomeAndDisclaimerLines(g),
  ];
  return `${lines.join("\n")}\n`;
}

export function reportJson(input: ReportInput): string {
  return `${JSON.stringify(
    {
      kind: input.kind,
      label: input.label,
      sample: {
        counts: input.sample.counts,
        missing: input.sample.missing,
      },
      lens: {
        selected: input.lensViews.filter((v) => v.lensSelected).length,
        total: input.lensViews.length,
        byCase: input.lensViews.map((v) => ({
          case: v.case,
          item: v.item,
          lens: `${v.lensId}@${v.lensVersion}`,
          selected: v.lensSelected,
          reason: v.selection.reason,
        })),
      },
      packets: input.packets.map((p) => ({
        case: p.case,
        item: p.baseline.item,
        baselineId: p.baseline.id,
        simplifiedId: p.simplified?.id ?? null,
        excluded: p.baseline.excluded,
        missing: [...p.baseline.missing, ...(p.simplified?.missing ?? [])],
      })),
      findingProblems: input.findingProblems,
      explanationProblems: input.explanationProblems,
      gradingSeed: input.gradingPacket.seed,
      graded: input.graded,
    },
    null,
    2,
  )}\n`;
}
