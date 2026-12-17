/** Writes a study's report for a person, from the model alone. */
import { escapeMarkdown } from "../store/markdown.ts";
import type { Group, ProcedureReport, StudyReport } from "./model.ts";
import type { Tally } from "./score.ts";

const VERDICTS = {
  "collect-evidence": "collect the missing evidence first",
  "checks-alone": "keep the checks alone",
  "evaluate-judge-further": "evaluate the judge further",
} as const;

/** Micro-dollars as dollars. */
const dollars = (micros: number): string =>
  `$${(micros / 1_000_000).toFixed(4)}`;

const table = (head: readonly string[], rows: readonly string[][]): string[] =>
  rows.length === 0
    ? []
    : [
        "",
        `| ${head.join(" | ")} |`,
        `| ${head.map(() => "---").join(" | ")} |`,
        ...rows.map((row) => `| ${row.join(" | ")} |`),
      ];

const list = (title: string, items: readonly string[]): string[] =>
  items.length === 0
    ? []
    : ["", title, "", ...items.map((item) => `- ${item}`)];

const tally = ({ confirmed, refuted, unknown }: Tally): string =>
  `${confirmed} / ${refuted} / ${unknown}`;

/** A group as the tables name it. */
const named = ({ cohort, basis }: Pick<Group, "cohort" | "basis">): string =>
  basis === "not-applicable" ? cohort : `${cohort}, ${basis}`;

const pairRows = (groups: readonly Group[]): string[][] =>
  groups.map((group) => [
    named(group),
    `${group.complete} of ${group.cases}`,
    String(group.effects.gains),
    String(group.effects.losses),
    String(group.effects.introduced),
    String(group.effects.avoided),
    String(group.effects.unknownDifferences),
    tally(group.effects.retained),
    String(group.ungraded),
    String(group.unpacked),
  ]);

const judgeRows = (groups: readonly Group[]): string[][] =>
  groups.map(({ judge, observations, ...group }) => [
    named(group),
    String(judge.confirm),
    String(judge.uncertain),
    String(judge.dismiss),
    String(judge.added),
    tally(observations.both),
    tally(observations.check),
    tally(observations.assisted),
  ]);

function procedureLines(one: ProcedureReport): string[] {
  const { decision, charges, seconds, remembered, groups } = one;
  const basis =
    decision.basis === null || decision.basis === "not-applicable"
      ? ""
      : `, from its ${decision.basis} pairs`;
  const others = groups.filter(
    (group) => group.decision !== null && group.basis !== decision.basis,
  );
  return [
    "",
    `## ${escapeMarkdown(one.instance)}`,
    "",
    `**${VERDICTS[decision.verdict]}** (rule ${decision.rule}${basis})`,
    ...list("Because:", decision.reasons.map(escapeMarkdown)),
    ...others.flatMap(({ basis: other, decision: also }) =>
      also === null
        ? []
        : [
            "",
            `Its ${other} pairs alone would say: ${VERDICTS[also.verdict]} (rule ${also.rule}).`,
          ],
    ),
    "",
    `${one.changes} changes in the range, ${one.excluded} of them left out with a reason.`,
    ...(one.stopped === null
      ? []
      : ["", `Stopped early: ${escapeMarkdown(one.stopped)}.`]),
    ...table(
      [
        "Pairs",
        "Complete",
        "Gains",
        "Losses",
        "Alarms introduced",
        "Alarms avoided",
        "Unknown differences",
        "Retained (confirmed / refuted / unknown)",
        "Ungraded items",
        "Pairs in no packet",
      ],
      pairRows(groups),
    ),
    ...table(
      [
        "Judge",
        "Confirmed",
        "Uncertain",
        "Dismissed",
        "Added",
        "Observed by both (confirmed / refuted / unknown)",
        "By the check alone",
        "By the assisted report alone",
      ],
      judgeRows(groups),
    ),
    ...list(
      "Incomplete pairs:",
      one.incomplete.map(
        (pair) =>
          `${pair.case} (${named(pair)}): ${pair.reasons.map(escapeMarkdown).join("; ")}`,
      ),
    ),
    ...list("Incidents without a clean change beside them:", one.unmatched),
    ...list(
      "Retries, which no count above includes:",
      one.retries.map(
        (retry) =>
          `${retry.case}, ${retry.arm} attempt ${retry.number}: ${retry.status}, ${retry.chargeMicroUsd === null ? "charge unknown" : dollars(retry.chargeMicroUsd)}`,
      ),
    ),
    "",
    `Charged ${dollars(charges.charged)}, ${dollars(charges.of_failures)} of it for requests that gave no usable report. Still held for requests whose charge is not known: ${dollars(charges.held)}. Sealed to cost at most ${dollars(charges.maximum)}.`,
    "",
    `Time in checks ${seconds.check.toFixed(1)} s, waiting for the judge ${seconds.judge.toFixed(1)} s.`,
    ...list(
      "The judge model may have learned what became of these changes:",
      remembered,
    ),
  ];
}

const GRADING = {
  "nothing-to-grade": "There is nothing to grade yet.",
  waiting: "The packet is not graded yet.",
  "no-packet":
    "The packet is not graded, and its words have expired, so it cannot be made again. Only a copy of it can still be graded.",
  graded: "Graded.",
} as const;

function gradingLines({ grading }: StudyReport): string[] {
  const { state, grader, due, finished_at, in_time, minutes } = grading;
  const who = grader === null ? "The grader" : escapeMarkdown(grader);
  const when =
    finished_at === null
      ? `${who} has until ${due}${in_time ? "" : ", which has passed"}.`
      : `${who} finished at ${finished_at}, ${in_time ? "within" : "after"} the week that ended ${due}, and spent ${minutes} minutes on the one packet all procedures share.`;
  return [
    "",
    "## Grading",
    "",
    due === null ? GRADING[state] : `${GRADING[state]} ${when}`,
  ];
}

/** The report as Markdown. */
export function renderStudyReport(report: StudyReport): string {
  const { study, sealed_at, as_of, model_knowledge_ends: knows } = report;
  const { departures } = report;
  return [
    `# Study ${study}`,
    "",
    `Sealed ${sealed_at}, as of ${as_of}. Private: it names changes and reasons that no other place may show.`,
    "",
    "A verdict authorizes nothing to run by itself.",
    ...(departures.length === 0
      ? []
      : [
          "",
          `**Not the pilot's study.** Its own: ${departures.join(", ")}. No verdict below is one of the pilot protocol.`,
        ]),
    ...report.procedures.flatMap(procedureLines),
    ...gradingLines(report),
    "",
    "## Limits",
    "",
    `- Savings: ${report.savings}`,
    `- ${knows === null ? "Nobody stated what the judge model knows, so every case counts as one it may remember." : `The judge model is said to know of nothing after ${knows}.`}`,
    "- Nothing here says which defects both reports missed.",
    "",
  ].join("\n");
}
