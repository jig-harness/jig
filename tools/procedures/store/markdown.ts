/**
 * `report.md`: a pure function of the report model. It states nothing the
 * model does not, so the two files never disagree. Stored text is escaped so
 * a claim cannot add markup, links or a table of its own.
 */
import type { FindingRow } from "./findings.ts";
import type { OutcomeRow } from "./outcomes.ts";
import type { ReportModel } from "./report.ts";

/** Escape text for one Markdown line or table cell. */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/\s*\n\s*/g, " ")
    .replace(/[\\`*_{}[\]<>()#+!|~&-]/g, (char) => `\\${char}`);
}

const usd = (micro: number): string => `US$${(micro / 1_000_000).toFixed(4)}`;
const code = (text: string): string => `\`${text.replaceAll("`", "'")}\``;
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

function findingLine(row: FindingRow): string {
  const place = `${row.instance ?? "unobserved"} / ${row.scope ?? "?"} / ${row.cause ?? "?"}`;
  const claim =
    row.claim ?? (row.claimDigest === null ? "no observation" : "expired");
  return `${code(row.id.slice(0, 11))} ${cell(place)}: ${row.status}, ${row.novelty ?? "unseen"}; ${cell(claim)}`;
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
        cell(
          `${row.instance ?? "?"} / ${row.scope ?? "?"} / ${row.cause ?? "?"}`,
        ),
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

/** Every finding with its status, so none is only in the JSON. */
function allFindings(model: ReportModel): string[] {
  const rows = model.findings.map((row) => [
    code(row.id.slice(0, 11)),
    cell(`${row.instance ?? "?"} / ${row.scope ?? "?"} / ${row.cause ?? "?"}`),
    row.status,
    row.novelty ?? "unseen",
    row.decision?.decision ?? "none",
    `${row.firstSeen ?? "?"} to ${row.lastSeen ?? "?"}`,
    cell(
      row.evidence
        .map(
          (item) =>
            `${item.case} ${item.arm} ${item.number}: ${item.inputs.join(", ")}`,
        )
        .join("; "),
    ),
  ]);
  return [
    "## All findings",
    "",
    ...table(
      ["Finding", "Cause", "Status", "Novelty", "Decision", "Seen", "Evidence"],
      rows,
    ),
  ];
}

function interventionRows(model: ReportModel): string[][] {
  const byKey = new Map(model.interventions.map((row) => [row.key, row]));
  return model.sections.awaitingMeasurement.flatMap((key) => {
    const row: OutcomeRow | undefined = byKey.get(key);
    return row === undefined
      ? []
      : [
          [
            code(row.change),
            row.verdict,
            row.dueDate,
            cell(row.owner),
            cell(row.reason),
          ],
        ];
  });
}

function measuredSection(model: ReportModel): string[] {
  const rows = model.interventions
    .filter((row) => !["pending", "overdue"].includes(row.verdict))
    .map((row) => [code(row.change), row.verdict, cell(row.reason)]);
  return [
    "## Measured outcomes",
    "",
    ...table(["Change", "Verdict", "Why"], rows),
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
      ["Case", "Arm", "Attempt", "Status", "Charge"],
      model.retries.map((item) => [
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
    ...table(["Case", "Arm", "Attempt", "Status", "Reason", "Charge"], rows),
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
    "## Interventions awaiting measurement",
    "",
    ...table(
      ["Change", "Verdict", "Due", "Owner", "Why"],
      interventionRows(model),
    ),
    ...measuredSection(model),
    ...findingSection(model, "Reopened", sections.reopened),
    ...rejectedSection(model),
    ...findingSection(model, "Resolved", sections.resolved),
    ...allFindings(model),
    ...pairSection(model),
    ...attemptSection(model),
    ...costSection(model),
    ...missingSection(model),
  ];
  return `${lines.join("\n")}\n`;
}
