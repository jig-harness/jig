/**
 * The study as text for a person and as JSON: what the frozen sample holds
 * first, then the blind reader's input, the shuffled grading, the paired
 * counts, the sample size, and latency and cost against the predeclared
 * limits, and last what none of it can claim.
 */
import { isoFromMs } from "../../plugin/shared/time.ts";
import type { FrozenAccount } from "./accounts.ts";
import type { Sample } from "./cases.ts";
import { CLAIM_CLASSES, type Claim } from "./claims.ts";
import type { Attempt, Graded, Tally } from "./grade.ts";
import type { BlindPacket, PacketOptions } from "./packet.ts";
import type { GradingPacket } from "./shuffle.ts";

export interface ReportInput {
  kind: "observation" | "demonstration";
  label: string;
  sample: Sample;
  packets: readonly BlindPacket[];
  accounts: ReadonlyMap<string, FrozenAccount>;
  accountProblems: readonly string[];
  claims: readonly Claim[];
  gradingPacket: GradingPacket;
  graded: Graded;
  attempts: readonly Attempt[];
  options: PacketOptions;
}

const LISTED = 10;

const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, one: string, many: string) =>
  `${count(n)} ${n === 1 ? one : many}`;
const at = (ms: number) => isoFromMs(ms);
const costText = (value: number) => value.toFixed(4);
const yes = (ok: boolean) => (ok ? "within" : "exceeded");

function listLimited(lines: readonly string[], label: string): string[] {
  if (lines.length === 0) return [];
  const shown = lines.slice(0, LISTED).map((line) => `  ${line}`);
  const more =
    lines.length > LISTED
      ? [`  and ${count(lines.length - LISTED)} more (--json lists them)`]
      : [];
  return [`${label} (${count(lines.length)})`, ...shown, ...more];
}

function tallyLines(name: string, tally: Tally): string[] {
  return [
    `${name} (${plural(tally.pairedCases, "paired case", "paired cases")}, ${plural(tally.claims, "claim", "claims")})`,
    `  material (decides the outcome): confirmed additions ${count(tally.material.confirmedAdditions)}; misses ${count(tally.material.misses)}; false alarms introduced ${count(tally.material.falseAlarmsIntroduced)}`,
    `  confirmed additions ${count(tally.confirmedAdditions)}; misses (valid findings lost) ${count(tally.misses)}; false alarms introduced ${count(tally.falseAlarmsIntroduced)} avoided ${count(tally.falseAlarmsAvoided)}; retained ${count(tally.retained)}`,
    `  unknowns ${count(tally.unknown)} (ordinary ${count(tally.unknownOrdinary)}, account ${count(tally.unknownAccount)})`,
    `  confirmed ${count(tally.confirmedOrdinary)} ordinary / ${count(tally.confirmedAccount)} account; refuted ${count(tally.refutedOrdinary)} ordinary / ${count(tally.refutedAccount)} account`,
    ...CLAIM_CLASSES.map((claimClass) => {
      const entry = tally.byClass[claimClass];
      return `  ${claimClass}: ordinary ${entry.ordinary.claims} claims (${entry.ordinary.confirmed} confirmed, ${entry.ordinary.refuted} refuted, ${entry.ordinary.unknown} unknown); account ${entry.account.claims} claims (${entry.account.confirmed} confirmed, ${entry.account.refuted} refuted, ${entry.account.unknown} unknown); confirmed additions ${entry.confirmedAdditions}`;
    }),
  ];
}

function inputHeader(input: ReportInput): string[] {
  const source =
    input.kind === "observation"
      ? `observation of real work: ${input.label}`
      : `demonstration on synthetic cases, not an observation: ${input.label}`;
  const s = input.sample.counts;
  return [
    "Blind reading study (experimental and read-only)",
    "It tests whether an independent reading of the diff's observable behaviour catches misleading pull request descriptions. It changes no review, merge gate or posting, and it does not check intent.",
    "",
    `Source    ${source}`,
    `Sample    ${plural(s.candidates, "candidate", "candidates")}; ${plural(s.included, "matched case", "matched cases")} (${count(s.ordinary)} ordinary, ${count(s.knownExamples)} known examples); ${count(s.excluded)} left out with missing evidence; ${count(s.editedLater)} with a description version edited later (never substituted)`,
    `          eligibility: ${count(s.eligible)} eligible, ${count(s.ineligible)} ineligible, ${count(s.unknownEligibility)} unknown`,
  ];
}

export function reportText(input: ReportInput): string {
  const lines: string[] = [...inputHeader(input)];
  lines.push(
    ...listLimited(
      input.sample.missing.map(
        (entry) => `${entry.case}: ${entry.code}: ${entry.detail}`,
      ),
      "Missing evidence",
    ),
    ...listLimited(
      input.sample.editedLater,
      "Description edited later (never substituted)",
    ),
  );
  const missingContext = input.packets.flatMap((packet) =>
    packet.missing.map((note) => `${packet.case}: ${note}`),
  );
  lines.push(
    `Blind reader input  ${plural(input.packets.length, "packet", "packets")}; bounded to ${input.options.contextLines} context lines and ${count(input.options.contextBytes)} bytes; description, title, commit messages, issue text, prior reviews, check results and future fixes excluded; ${plural(missingContext.length, "path without context", "paths without context")}`,
    ...listLimited(missingContext, "Packets with missing context"),
    ...listLimited(input.accountProblems, "Account problems"),
    `Grading    ${plural(input.gradingPacket.entries.length, "shuffled claim", "shuffled claims")} without arm labels (seed ${input.gradingPacket.seed}); ${count(input.graded.grading.verdicts.missing)} missing verdicts, ${count(input.graded.grading.verdicts.duplicates)} duplicate verdicts; ${count(input.graded.grading.verdicts.confirmed)} confirmed, ${count(input.graded.grading.verdicts.refuted)} refuted, ${count(input.graded.grading.verdicts.unknown)} unknown`,
    ...listLimited(
      input.graded.grading.verdicts.missingIds,
      "Missing verdicts",
    ),
    ...listLimited(
      input.graded.grading.verdicts.duplicateIds,
      "Duplicate verdicts",
    ),
    `Sample     ${count(input.graded.size.complete)} complete of ${count(input.graded.size.frozen)} matched (${count(input.graded.size.ordinaryComplete)} ordinary, ${count(input.graded.size.knownComplete)} known examples); ${count(input.graded.size.incomplete.length)} incomplete; ${count(input.graded.size.attemptsOnExcluded)} attempts on excluded cases`,
    "Sample by change size (complete cases only)",
  );
  for (const band of ["xs", "small", "medium", "large"] as const) {
    const entry = input.graded.size.bySize[band];
    lines.push(
      `  ${band.padEnd(7)} ordinary ${count(entry.ordinary)}, known ${count(entry.known)}`,
    );
  }
  lines.push(
    ...listLimited(
      input.graded.size.incomplete.map(
        (entry) => `${entry.case}: ${entry.reasons.join("; ")}`,
      ),
      "Incomplete pairs (excluded from paired counts)",
    ),
  );
  const cost = input.graded.cost;
  lines.push(
    `Cost and latency  ${plural(cost.attempts, "attempt", "attempts")} (${plural(cost.failed, "failed attempt", "failed attempts")} included, ${plural(cost.retries, "retry", "retries")}); cost ${costText(cost.cost)} against limit ${costText(input.graded.checks.limits.maxCost)} (${yes(input.graded.checks.costWithin)}); latency ${cost.latencyMs} ms against limit ${input.graded.checks.limits.maxLatencyMs} ms (${yes(input.graded.checks.latencyWithin)}); grading time ${cost.gradingLatencyMs} ms`,
  );
  for (const stage of [
    "blind",
    "ordinary",
    "account",
    "compare",
    "grade",
  ] as const) {
    const entry = cost.byStage[stage];
    lines.push(
      `  ${stage}: ${plural(entry.attempts, "attempt", "attempts")} (${entry.failed} failed), ${entry.latencyMs} ms, cost ${costText(entry.cost)}`,
    );
  }
  const limits = input.graded.checks.limits;
  lines.push(
    `Limits    minimum complete ordinary cases ${limits.minCompleteSample} (${input.graded.checks.sampleMet ? "met" : "not met"}); ${plural(input.accounts.size, "frozen account", "frozen accounts")}`,
    `Criteria  maximum cost ${costText(limits.maxCost)}; maximum latency ${limits.maxLatencyMs} ms; tolerable false alarms ${limits.tolerableFalseAlarms} introduced; tolerable valid findings lost ${limits.tolerableValidLost}; minimum confirmed additions ${limits.minConfirmedAdditions}`,
    ...tallyLines("Ordinary cases", input.graded.grading.ordinary),
    ...tallyLines(
      "Known examples (separate, never pooled)",
      input.graded.grading.known,
    ),
    `${count(input.graded.grading.claimsIgnored)} claims on incomplete pairs were excluded from the paired counts`,
    `Outcome   ${outcomeTitle(input.graded.outcome.outcome)}`,
    ...input.graded.outcome.reasons.map((reason) => `  ${reason}`),
    "",
    "What this cannot claim",
    "- The study changes no review, merge gate, posting or merge authority. Ordinary semantic review is preserved.",
    "- It does not check intent: whether the change does what the issue and its acceptance criteria asked.",
    "- It does not show time saved, and it attributes none to either arm.",
    "- A missing later fix does not refute a claim, and a changed description alone never changes the blind reader's input.",
    "- The proposed Procedures pilot judge sees the baseline, so it cannot serve as the blind reader unchanged; the blind reader needs a separate fresh profile.",
  );
  return `${lines.join("\n")}\n`;
}

function outcomeTitle(outcome: "act" | "leave-alone" | "withhold"): string {
  if (outcome === "act") {
    return "act — the evidence supports a larger trial, never a live gate";
  }
  if (outcome === "leave-alone") {
    return "leave ordinary review alone — a negative result, recorded as one";
  }
  return "withhold judgement — the evidence is not enough to decide";
}

/** The study as JSON: no maps, and every evidence gap listed. */
export function reportJson(input: ReportInput): Record<string, unknown> {
  return {
    kind: input.kind,
    label: input.label,
    options: input.options,
    sample: {
      counts: input.sample.counts,
      cases: input.sample.cases.map((c) => ({
        id: c.id,
        head: c.head,
        at: at(c.at),
        known: c.known,
        eligibility: c.eligibility,
        size: c.size,
        descriptionAt: at(c.description.at),
        reviews: c.reviews.length,
      })),
      missing: input.sample.missing,
      editedLater: input.sample.editedLater,
    },
    packets: input.packets,
    accounts: [...input.accounts.values()].map((account) => ({
      ...account,
      frozenAt: at(account.frozenAt),
    })),
    accountProblems: input.accountProblems,
    claims: input.claims,
    gradingPacket: {
      seed: input.gradingPacket.seed,
      entries: input.gradingPacket.entries,
    },
    graded: input.graded,
    attempts: input.attempts.map((attempt) => ({ ...attempt })),
  };
}
