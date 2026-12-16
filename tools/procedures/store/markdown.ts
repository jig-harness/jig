/**
 * `report.md`: a pure function of the report model. It states nothing the
 * model does not, so the two files never disagree. Stored text is escaped so
 * a claim cannot add markup, links or a table of its own.
 */
import type { FindingRow } from "./findings.ts";
import type { OutcomeRow } from "./outcomes.ts";
import type { ReportModel } from "./report.ts";

/**
 * Escape text for one Markdown line or table cell: every line ending and
 * control character becomes a space, what would reorder the text on screen is
 * dropped, and no character starts markup, ends a cell or makes a bare address
 * a link.
 */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/[\s\p{Cc}\u2028\u2029]+/gu, " ")
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/[\\`*_{}[\]<>()#+!|~&@-]/g, (char) => `\\${char}`)
    .replaceAll("://", ":\\/\\/")
    .replace(/(www)\./gi, "$1\\.");
}

const usd = (micro: number): string => `US$${(micro / 1_000_000).toFixed(4)}`;
/** A digest or identity this store made, never text a record brought. */
const code = (digest: string): string => `\`${digest}\``;
const cell = escapeMarkdown;

function table(header: string[], rows: string[][]): string[] {
  if (rows.length === 0) return ["None.", ""];
  return [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
    "",
  ];
}

const NOT_HELD = "text not held (see Missing evidence)";
const placeOf = (row: FindingRow): string =>
  cell(`${row.instance ?? "?"} / ${row.scope ?? "?"} / ${row.cause ?? "?"}`);

const controlOnly = (row: FindingRow): boolean =>
  row.cohorts.length > 0 && row.cohorts.every((name) => name === "control");

const claimOf = (row: FindingRow): string =>
  cell(row.claim ?? (row.claimDigest === null ? "no observation" : NOT_HELD));

function findingLine(row: FindingRow): string {
  return `${code(row.id.slice(0, 11))} ${placeOf(row)}: ${row.status}, ${row.novelty ?? "unseen"}${controlOnly(row) ? ", control case only" : ""}; ${claimOf(row)}`;
}

function findingSection(
  model: ReportModel,
  title: string,
  ids: string[],
): string[] {
  const byId = new Map(model.findings.map((row) => [row.id, row]));
  const rows = ids.flatMap((id) => {
    const row = byId.get(id);
    return row === undefined ? [] : [`- ${findingLine(row)}`];
  });
  return [`## ${title}`, "", ...(rows.length === 0 ? ["None."] : rows), ""];
}

function rejectedSection(model: ReportModel): string[] {
  const byId = new Map(model.findings.map((row) => [row.id, row]));
  const rows = model.sections.rejected.flatMap((id) => {
    const row = byId.get(id);
    if (row?.decision == null) return [];
    return [
      [
        code(id.slice(0, 11)),
        placeOf(row),
        cell(row.decision.reason),
        cell(row.decision.revisit),
        String(row.recurrencesSinceDecision),
      ],
    ];
  });
  return [
    "## Rejected",
    "",
    ...table(
      ["Finding", "Cause", "Reason", "Revisit when", "Seen again"],
      rows,
    ),
  ];
}

/** Every decision, so a reason outlives the revisit or recurrence that ended it. */
function decisionSection(model: ReportModel): string[] {
  const rows = model.findings.flatMap((row) =>
    [
      ...row.decisions.map((item) => [
        code(row.id.slice(0, 11)),
        item.date,
        item.decision,
        cell(item.reason),
        cell(item.revisit),
        item.date === row.decision?.date ? "yes" : "no",
      ]),
      ...row.revisits.map((item) => [
        code(row.id.slice(0, 11)),
        item.metAt,
        "condition met",
        cell(item.evidence.join("; ")),
        "",
        "",
      ]),
    ].sort((a, b) => ((a[1] ?? "") < (b[1] ?? "") ? -1 : 1)),
  );
  return [
    "## Decisions",
    "",
    ...table(
      ["Finding", "Date", "Decision", "Reason", "Revisit when", "Stands"],
      rows,
    ),
  ];
}

function studySection(model: ReportModel): string[] {
  const day = (study: ReportModel["studies"][number]) => [
    code(study.id.slice(0, 8)),
    study.sealedAt,
    cell(study.protocol),
    String(study.cases),
    cell(
      study.exclusions
        .map((item) => `${item.instance}/${item.case}: ${item.reason}`)
        .join("; "),
    ),
  ];
  return [
    "## Studies",
    "",
    ...table(
      ["Study", "Sealed", "Protocol", "Cases", "Excluded"],
      model.studies.map(day),
    ),
  ];
}

/** Every finding with its status, so none is only in the JSON. */
function allFindings(model: ReportModel): string[] {
  const rows = model.findings.map((row) => [
    code(row.id.slice(0, 11)),
    placeOf(row),
    row.status,
    row.novelty ?? "unseen",
    claimOf(row),
    cell(row.recommendation ?? NOT_HELD),
    row.cohorts.join(", "),
    row.decision?.decision ?? "none",
    `${row.firstSeen ?? "?"} to ${row.lastSeen ?? "?"}`,
    cell(
      row.evidence
        .map(
          (item) =>
            `${item.study.slice(0, 8)} ${item.case} ${item.arm} ${item.number}: ${item.inputs.join(", ")}`,
        )
        .join("; "),
    ),
  ]);
  return [
    "## All findings",
    "",
    ...table(
      [
        "Finding",
        "Cause",
        "Status",
        "Novelty",
        "Claim",
        "Recommendation",
        "Cohorts",
        "Decision",
        "Seen",
        "Evidence",
      ],
      rows,
    ),
  ];
}

const INTERVENTION_HEADER = [
  "Finding",
  "Change",
  "Recheck needs",
  "Verdict",
  "Baseline",
  "Follow-up",
  "Due",
  "Owner",
  "Reopen when",
  "Why",
];

function interventionRow(row: OutcomeRow): string[] {
  const value = (item: { value: number; unit: string }) =>
    cell(`${item.value} ${item.unit}`);
  return [
    code(row.finding.slice(0, 11)),
    cell(row.change),
    cell(`revision ${row.correctedRevision}; ${row.requiredProbes.join(", ")}`),
    row.verdict,
    `${value(row.baseline)}, ${row.baseline.from} to ${row.baseline.to}`,
    row.measured === null ? "none" : value(row.measured),
    row.dueDate,
    cell(row.owner),
    cell(row.reopening),
    cell(row.reason),
  ];
}

function interventionSections(model: ReportModel): string[] {
  const { awaitingMeasurement } = model.sections;
  const byKey = new Map(model.interventions.map((row) => [row.key, row]));
  const waiting = awaitingMeasurement.flatMap((key) => byKey.get(key) ?? []);
  const measured = model.interventions.filter(
    (row) => !awaitingMeasurement.includes(row.key),
  );
  return [
    "## Interventions awaiting measurement",
    "",
    ...table(INTERVENTION_HEADER, waiting.map(interventionRow)),
    "## Measured outcomes",
    "",
    ...table(INTERVENTION_HEADER, measured.map(interventionRow)),
    "## Rechecks",
    "",
    "What each recheck did to its finding, whatever its measurement says.",
    "",
    ...table(
      ["Finding", "Change", "At", "Source", "Revision", "Effect", "Why"],
      model.interventions.flatMap((row) =>
        row.rechecks.map((item) => [
          code(row.finding.slice(0, 11)),
          cell(row.change),
          item.at,
          item.source,
          cell(item.revision),
          item.effect,
          cell(item.reason),
        ]),
      ),
    ),
  ];
}

function pairSection(model: ReportModel): string[] {
  const rows = model.pairs.map((pair) => [
    code(pair.study.slice(0, 8)),
    cell(pair.instance),
    pair.cohort,
    pair.basis,
    `${pair.complete} of ${pair.cases}`,
    `${pair.counts.retained} / ${pair.counts.uncertain} / ${pair.counts.dismissed} / ${pair.counts.added}`,
  ]);
  const incomplete = model.pairs.flatMap((pair) =>
    pair.incomplete.map((item) => [
      code(pair.study.slice(0, 8)),
      cell(`${pair.instance}/${item.case}`),
      cell(item.reasons.join("; ")),
    ]),
  );
  return [
    "## Pairs",
    "",
    "Complete pairs, then retained / uncertain / dismissed / added, per study, instance, cohort and basis. Never pooled.",
    "",
    ...table(
      ["Study", "Instance", "Cohort", "Basis", "Complete", "R / U / D / A"],
      rows,
    ),
    "### Incomplete pairs",
    "",
    ...table(["Study", "Case", "Reasons"], incomplete),
    "### Retries",
    "",
    ...table(
      ["Study", "Case", "Arm", "Attempt", "Status", "Charge"],
      model.retries.map((item) => [
        code(item.study.slice(0, 8)),
        cell(`${item.instance}/${item.case}`),
        item.arm,
        String(item.number),
        item.status,
        item.chargeMicroUsd === null ? "unresolved" : usd(item.chargeMicroUsd),
      ]),
    ),
  ];
}

function attemptSection(model: ReportModel): string[] {
  const rows = model.attempts
    .filter((item) => item.status !== "complete")
    .map((item) => [
      code(item.study.slice(0, 8)),
      cell(`${item.instance}/${item.case}`),
      item.arm,
      String(item.number),
      item.status,
      cell(item.reason ?? ""),
      item.chargeMicroUsd === null ? "unresolved" : usd(item.chargeMicroUsd),
    ]);
  return [
    "## Incomplete attempts",
    "",
    ...table(
      ["Study", "Case", "Arm", "Attempt", "Status", "Reason", "Charge"],
      rows,
    ),
  ];
}

function costSection(model: ReportModel): string[] {
  const { costs } = model;
  return [
    "## Costs",
    "",
    `- Charged: ${usd(costs.chargedMicroUsd)}, of which retries ${usd(costs.retryMicroUsd)}.`,
    `- Unresolved charges: ${costs.unresolvedAttempts}, holding ${usd(costs.heldMicroUsd)} in reservations.`,
    ...costs.byInstance.map(
      (item) =>
        `- ${code(item.study.slice(0, 8))} ${cell(item.instance)}: ${usd(item.chargedMicroUsd)}, ${item.unresolvedAttempts} unresolved.`,
    ),
    "",
  ];
}

function missingSection(model: ReportModel): string[] {
  const rows = model.missingEvidence.map((item) => [
    code(item.digest.slice(0, 12)),
    item.state,
    cell(item.neededBy.join("; ")),
    cell(item.irreproducible.join(", ")),
  ]);
  return [
    "## Missing evidence",
    "",
    "A missing, expired or damaged bundle makes the comparisons that need it irreproducible.",
    "",
    ...table(["Bundle", "State", "Needed by", "Cannot be reproduced"], rows),
  ];
}

/** The Markdown report for a model. */
export function renderMarkdown(model: ReportModel): string {
  const { sections } = model;
  const lines = [
    `# Procedure findings for ${cell(model.repository)}`,
    "",
    `Store revision ${model.storeRevision}, as of ${model.asOf}.`,
    "",
    ...findingSection(model, "New or changed findings", sections.newOrChanged),
    ...findingSection(
      model,
      "Outstanding decisions",
      sections.outstandingDecisions,
    ),
    ...interventionSections(model),
    ...findingSection(model, "Reopened", sections.reopened),
    ...rejectedSection(model),
    ...findingSection(model, "Resolved", sections.resolved),
    ...allFindings(model),
    ...decisionSection(model),
    ...studySection(model),
    ...pairSection(model),
    ...attemptSection(model),
    ...costSection(model),
    ...missingSection(model),
  ];
  return `${lines.join("\n")}\n`;
}
