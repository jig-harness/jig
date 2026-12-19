import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "../../../lib/findings.ts";
import { swallow } from "../../../plugin/shared/errors.ts";
import {
  type CatalogOperation,
  inventoryProblems,
  readCatalogOperations,
  sha256,
} from "./catalog-ops.ts";
import type { HubModelIndex, OperationEntry, Rule } from "./index-types.ts";
import { readQuintSource } from "./quint-source.ts";
import { LEAN_SYNTAX, blankCommentsAndStrings } from "./source-scan.ts";

export const INDEX_PATH = "formal/hub/index.json";
const RULE = "hub-models";
const VERIFICATION_DOC = "design/hub-verification.md";
const MATRIX_DOC = "design/hub-protocol/verification-matrix.md";
/** A real issue number: `#0` and leading zeros are placeholders. */
const ISSUE = /^#[1-9]\d*$/;

type Report = (finding: Omit<Finding, "rule">) => void;

const HOW_TO_REGENERATE =
  "Edit formal/hub/index.json, then run `bun tools/formal/check-hub-models.ts --write`.";

function reporter(findings: Finding[], file: string): Report {
  return (finding) => findings.push({ rule: RULE, file, ...finding });
}

/** The required rules: each row of the doc's table of boundaries, with the
    deliberate fault its check must catch. `problems` lists what the reader
    could not parse, so a renamed heading or a boundary cell that lost its
    link cannot shrink the set of rules silently. */
export function requiredRulesWithProblems(root: string): {
  rules: { boundary: string; fault: string }[];
  problems: string[];
} {
  const text = readFileSync(join(root, VERIFICATION_DOC), "utf8");
  const start = text.indexOf("## Which rules to prove");
  if (start === -1)
    return {
      rules: [],
      problems: [`${VERIFICATION_DOC} has no "Which rules to prove" section`],
    };
  const end = text.indexOf("\n## ", start + 1);
  const rules: { boundary: string; fault: string }[] = [];
  const problems: string[] = [];
  const section = text.slice(start, end === -1 ? undefined : end);
  for (const line of section.split("\n")) {
    const row = requiredRuleRow(line);
    if (row === "skip") continue;
    if (row === undefined)
      problems.push(
        `${VERIFICATION_DOC}: a row of the required-rules table has no linked boundary or no deliberate fault: ${line.slice(0, 80)}`,
      );
    else rules.push(row);
  }
  if (rules.length === 0 && problems.length === 0)
    problems.push(`${VERIFICATION_DOC}: the required-rules table is empty`);
  return { rules, problems };
}

/** One table line as a required rule, "skip" for a line that is not a row,
    or nothing for a row that cannot be read. */
function requiredRuleRow(
  line: string,
): { boundary: string; fault: string } | "skip" | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return "skip";
  const cells = trimmed.split("|").map((cell) => cell.trim());
  const first = cells[1] ?? "";
  if (/^:?-+:?$/.test(first) || first === "Boundary") return "skip";
  const boundary = LINKED_BOUNDARY.exec(first)?.[1];
  const fault = cells[3] ?? "";
  return boundary === undefined || fault === ""
    ? undefined
    : { boundary, fault };
}

/** A boundary cell: the name, linked to its target. */
const LINKED_BOUNDARY = /^\[([^\]]+)\]\([^)\s]+\)/;

export function requiredRules(
  root: string,
): { boundary: string; fault: string }[] {
  return requiredRulesWithProblems(root).rules;
}

/** One matrix row for an operation: its id, kind and risk class, or nothing
    when the row is not in that form for the operation's catalog kind (checked
    when the kinds are given). */
function matrixRow(
  line: string,
  kinds: ReadonlyMap<string, string> | undefined,
): { id: string; risk: string } | undefined {
  const match = /^\| `(OP-[A-Z]+-\d{2})` `([^`]+)` \| ([^|]*?) \|/.exec(line);
  const [, id, kind, risk] = match ?? [];
  if (id === undefined || kind === undefined || risk === undefined)
    return undefined;
  return kinds === undefined || kinds.get(id) === kind
    ? { id, risk }
    : undefined;
}

/** The risk class of each operation in the verification matrix, the operations
    the matrix lists more than once, and the rows that name an operation but
    cannot be read: a row not in the form of a table row for that operation
    and its catalog kind (checked when the catalog's kinds are given). */
export function matrixRiskRows(
  root: string,
  kinds?: ReadonlyMap<string, string>,
): {
  risks: Map<string, string>;
  duplicates: string[];
  malformed: string[];
} {
  const text = readFileSync(join(root, MATRIX_DOC), "utf8");
  const risks = new Map<string, string>();
  const duplicates: string[] = [];
  const malformed: string[] = [];
  for (const line of text.split("\n").map((l) => l.trim())) {
    if (!/^\|\s*`?OP-/.test(line)) continue;
    const row = matrixRow(line, kinds);
    if (row === undefined) malformed.push(line.slice(0, 80));
    else {
      if (risks.has(row.id)) duplicates.push(row.id);
      risks.set(row.id, row.risk);
    }
  }
  return { risks, duplicates, malformed };
}

/** The risk class of each operation in the verification matrix. */
export function matrixRisks(root: string): Map<string, string> {
  return matrixRiskRows(root).risks;
}

function checkRequiredRules(
  root: string,
  index: HubModelIndex,
  report: Report,
): void {
  const required = requiredRulesWithProblems(root);
  for (const problem of required.problems)
    report({
      problem,
      remedy:
        "Restore the section and its linked table so every required rule is read.",
    });
  for (const row of required.rules) {
    const rule = index.rules.find((r) => r.boundary === row.boundary);
    if (rule === undefined) {
      report({
        problem: `required rule "${row.boundary}" (${VERIFICATION_DOC}#which-rules-to-prove) has no model`,
        remedy:
          "Add a rule for the boundary with its model, transitions and seeded fault.",
      });
    } else if (!rule.faults.some((f) => f.fault === row.fault)) {
      report({
        problem: `rule ${rule.id} does not carry the required fault "${row.fault}"`,
        remedy:
          "Add a fault whose text is the document's, driven by a faulty step that violates a safety property.",
      });
    }
  }
}

function checkModelFile(
  root: string,
  rule: Rule,
  report: Report,
): string | undefined {
  const path = join(root, rule.model.path);
  if (!existsSync(path)) {
    report({
      problem: `rule ${rule.id}: model ${rule.model.path} does not exist (moved or deleted)`,
      remedy: `Restore the model or point the rule at its new path. ${HOW_TO_REGENERATE}`,
    });
    return undefined;
  }
  const text = readFileSync(path, "utf8");
  if (sha256(text) !== rule.model.sha256) {
    report({
      problem: `rule ${rule.id}: model ${rule.model.path} changed since the index recorded it`,
      remedy: `Review the change against the rule's transitions, then ${HOW_TO_REGENERATE}`,
    });
  }
  return text;
}

function checkMappedActions(
  rule: Rule,
  actions: readonly string[],
  report: Report,
): void {
  const listed = new Set<string>();
  for (const t of rule.transitions) {
    if (listed.has(t.action))
      report({
        problem: `rule ${rule.id}: action ${t.action} has more than one entry in transitions`,
        remedy: "Keep one entry per action.",
      });
    listed.add(t.action);
  }
  for (const action of actions)
    if (!listed.has(action))
      report({
        problem: `rule ${rule.id}: model action ${action} has no entry in transitions`,
        remedy:
          "Map every action to the operations it models, or mark it init, environment or driver.",
      });
  for (const transition of rule.transitions)
    if (!actions.includes(transition.action))
      report({
        problem: `rule ${rule.id}: transition ${transition.action} is not an action of ${rule.model.path}`,
        remedy: "Remove the stale entry or restore the action in the model.",
      });
}

function checkTransitions(
  rule: Rule,
  actions: readonly string[],
  report: Report,
): void {
  checkMappedActions(rule, actions, report);
  const assumptions = new Set(rule.assumptions.map((a) => a.id));
  for (const t of rule.transitions) {
    if (t.kind !== "transition" && t.operations.length > 0)
      report({
        problem: `rule ${rule.id}: ${t.kind} ${t.action} lists operations, but only a transition models one`,
        remedy:
          "Move the operations to the transition that carries them, or make the action a transition.",
      });
    if (t.kind === "transition" && t.operations.length === 0)
      report({
        problem: `rule ${rule.id}: transition ${t.action} names no catalog operation`,
        remedy:
          "List the operations the action models, or make it an environment event with an assumption.",
      });
    if (
      t.kind === "environment" &&
      (t.assumption === undefined || !assumptions.has(t.assumption))
    )
      report({
        problem: `rule ${rule.id}: environment event ${t.action} names no declared assumption`,
        remedy: "Declare the assumption the event stands for and name it.",
      });
  }
}

function checkProperties(
  rule: Rule,
  source: ReturnType<typeof readQuintSource>,
  report: Report,
): void {
  if (!source.modules.includes(rule.model.module))
    report({
      problem: `rule ${rule.id}: module ${rule.model.module} is not declared in ${rule.model.path}`,
      remedy: "Name the model's module.",
    });
  const vals = new Set(source.vals);
  for (const name of [...rule.safety, rule.witness])
    if (!vals.has(name))
      report({
        problem: `rule ${rule.id}: property ${name} is not defined in ${rule.model.path}`,
        remedy: "Define the property or remove the reference.",
      });
  const drivers = new Set(
    rule.transitions.filter((t) => t.kind === "driver").map((t) => t.action),
  );
  if (!drivers.has("step"))
    report({
      problem: `rule ${rule.id}: the safe driver \`step\` is not declared`,
      remedy: "Declare the safe driver as kind driver.",
    });
  if (rule.faults.length === 0)
    report({
      problem: `rule ${rule.id}: no seeded fault`,
      remedy: "Seed at least one fault the check must catch.",
    });
  for (const fault of rule.faults) {
    if (!drivers.has(fault.step))
      report({
        problem: `rule ${rule.id}: fault ${fault.id} runs ${fault.step}, which is not a declared driver`,
        remedy: "Declare the faulty driver and define it in the model.",
      });
    if (!rule.safety.includes(fault.invariant))
      report({
        problem: `rule ${rule.id}: fault ${fault.id} expects ${fault.invariant}, which is not one of the rule's safety properties`,
        remedy: "Name a safety property.",
      });
  }
}

const THEOREM_NAME = /^[A-Za-z_][A-Za-z0-9_.']*$/;

function checkProof(root: string, rule: Rule, report: Report): void {
  if (rule.proof.status !== "proved") return;
  const theorems = rule.proof.theorems ?? [];
  const lean = blankCommentsAndStrings(leanSources(root), LEAN_SYNTAX);
  for (const theorem of theorems) {
    if (!THEOREM_NAME.test(theorem))
      report({
        problem: `rule ${rule.id}: proof ${theorem} is not a theorem name`,
        remedy: "Name an existing theorem.",
      });
    else if (
      !new RegExp(
        `(?:^|[\\s;])(?:theorem|lemma)\\s+${theorem.replaceAll(".", "\\.")}(?![A-Za-z0-9_.'])`,
        "m",
      ).test(lean)
    )
      report({
        problem: `rule ${rule.id}: proof ${theorem} is not declared under formal/`,
        remedy: "Name an existing theorem.",
      });
  }
  if (theorems.length === 0)
    report({
      problem: `rule ${rule.id}: a proved rule lists no theorem`,
      remedy: "List the theorem names.",
    });
}

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch (error) {
    swallow(error, `the path ${path} cannot be read as a file`);
    return false;
  }
};

/** Runnable evidence is source, never a document that describes a replay. */
const RUNNABLE = /\.[cm]?[jt]s$/;

function checkReplay(root: string, rule: Rule, report: Report): void {
  if (rule.replay.status !== "ready") return;
  const tests = rule.replay.tests ?? [];
  if (tests.length === 0)
    report({
      problem: `rule ${rule.id}: a ready replay lists no test`,
      remedy: "Name the tests that replay the traces.",
    });
  for (const path of [rule.replay.adapter, ...tests])
    if (path === undefined || !RUNNABLE.test(path) || !isFile(join(root, path)))
      report({
        problem: `rule ${rule.id}: replay reference ${path ?? "(adapter)"} is not a runnable TypeScript file`,
        remedy:
          "Name the adapter and the tests (.ts files in the repository) that replay the traces.",
      });
}

function checkObligations(root: string, rule: Rule, report: Report): void {
  for (const [name, obligation, settled] of [
    ["proof", rule.proof, "proved"],
    ["replay", rule.replay, "ready"],
  ] as const) {
    if (obligation.status !== "planned" && obligation.status !== settled)
      report({
        problem: `rule ${rule.id}: ${name} status ${obligation.status} is not planned or ${settled}`,
        remedy: `A ${name} is planned or ${settled}.`,
      });
    if (obligation.status === "planned" && !ISSUE.test(obligation.issue ?? ""))
      report({
        problem: `rule ${rule.id}: planned ${name} names no issue`,
        remedy: "Name the issue that delivers it, as #NNNN.",
      });
  }
  checkProof(root, rule, report);
  checkReplay(root, rule, report);
}

function leanSources(root: string): string {
  const parts: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (entry.name === ".lake" || entry.name === "node_modules") continue;
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith(".lean"))
        parts.push(readFileSync(join(root, rel), "utf8"));
    }
  };
  walk("formal");
  return parts.join("\n");
}

function checkRule(root: string, rule: Rule, report: Report): void {
  const text = checkModelFile(root, rule, report);
  if (text !== undefined) {
    const source = readQuintSource(text, rule.model.module);
    checkTransitions(rule, source.actions, report);
    checkProperties(rule, source, report);
  }
  checkObligations(root, rule, report);
}

function checkAgainstCatalog(
  entry: OperationEntry,
  catalog: CatalogOperation,
  risk: string | undefined,
  report: Report,
): void {
  const where = `operation ${entry.id}`;
  const review = `Review the models, then ${HOW_TO_REGENERATE}`;
  if (entry.version !== catalog.version)
    report({
      problem: `${where}: index records version ${entry.version}, catalog has ${catalog.version}`,
      remedy: review,
    });
  if (entry.kind !== catalog.kind)
    report({
      problem: `${where}: index records kind ${entry.kind}, catalog has ${catalog.kind}`,
      remedy: review,
    });
  if (entry.spec !== catalog.spec)
    report({
      problem: `${where}: specified in ${catalog.spec}, index records ${entry.spec} (moved)`,
      remedy: `Confirm the models still cover the moved section, then ${HOW_TO_REGENERATE}`,
    });
  if (entry.specSha256 !== catalog.specSha256)
    report({
      problem: `${where}: its catalog section changed since the index recorded it`,
      remedy:
        "Update the model, or state in unchangedReason why the change leaves it unchanged, then run `bun tools/formal/check-hub-models.ts --write`.",
    });
  if (risk !== undefined && entry.risk !== risk)
    report({
      problem: `${where}: index risk ${entry.risk} differs from the verification matrix (${risk})`,
      remedy: "Use the matrix's class.",
    });
}

function checkOperationEntry(
  entry: OperationEntry,
  catalog: CatalogOperation,
  risk: string | undefined,
  rules: ReadonlyMap<string, Rule>,
  report: Report,
): void {
  const where = `operation ${entry.id}`;
  checkAgainstCatalog(entry, catalog, risk, report);
  for (const id of entry.rules) {
    const rule = rules.get(id);
    if (rule === undefined)
      report({
        problem: `${where}: names unknown rule ${id}`,
        remedy: "Name an indexed rule.",
      });
    else if (
      !rule.transitions.some(
        (t) => t.kind === "transition" && t.operations.includes(entry.id),
      )
    )
      report({
        problem: `${where}: rule ${id} has no transition that models it`,
        remedy:
          "Map a transition of the rule to the operation, or remove the rule from the operation.",
      });
  }
  checkDisposition(entry, risk, report);
}

function checkDisposition(
  entry: OperationEntry,
  risk: string | undefined,
  report: Report,
): void {
  const where = `operation ${entry.id}`;
  if (entry.disposition === "modeled") {
    if (entry.rules.length === 0)
      report({
        problem: `${where}: marked modeled but no rule models it`,
        remedy: "List the rules or change the disposition.",
      });
    return;
  }
  if (entry.rules.length > 0)
    report({
      problem: `${where}: ${entry.disposition} but lists rules`,
      remedy: "Mark it modeled or clear the rules.",
    });
  if ((entry.reason ?? "") === "")
    report({
      problem: `${where}: ${entry.disposition} without a reason`,
      remedy: "State why no model covers it.",
    });
  checkUnmodeledRisk(entry, risk, report);
}

/** An authority or ordering operation left unmodeled must be deferred to an issue. */
function checkUnmodeledRisk(
  entry: OperationEntry,
  risk: string | undefined,
  report: Report,
): void {
  const where = `operation ${entry.id}`;
  const serious = risk === "A" || risk === "B";
  if (
    (entry.disposition === "deferred" || serious) &&
    !ISSUE.test(entry.issue ?? "")
  )
    report({
      problem: `${where}: authority or ordering risk (${risk ?? "?"}) left unmodeled without an issue`,
      remedy: "Name the issue that models it, as #NNNN, and mark it deferred.",
    });
  if (serious && entry.disposition !== "deferred")
    report({
      problem: `${where}: risk ${risk} must be modeled or deferred, not ${entry.disposition}`,
      remedy: "Model it or defer it with an issue.",
    });
}

function indexOperations(
  index: HubModelIndex,
  report: Report,
): Map<string, OperationEntry> {
  const indexed = new Map<string, OperationEntry>();
  for (const entry of index.operations) {
    if (indexed.has(entry.id))
      report({
        problem: `operation ${entry.id} is indexed twice`,
        remedy: "Keep one entry.",
      });
    indexed.set(entry.id, entry);
  }
  return indexed;
}

function checkTransitionOperations(
  index: HubModelIndex,
  indexed: ReadonlyMap<string, OperationEntry>,
  report: Report,
): void {
  for (const rule of index.rules)
    for (const t of rule.transitions)
      for (const id of t.kind === "transition" ? t.operations : [])
        if (!indexed.get(id)?.rules.includes(rule.id))
          report({
            problem: `rule ${rule.id}: transition ${t.action} models ${id}, which does not list the rule`,
            remedy: "List the rule on the operation.",
          });
}

/** Report the matrix rows that cannot be read or repeat an operation, and
    return its risk classes. */
function reportMatrixRows(
  root: string,
  catalog: ReadonlyMap<string, { kind: string }>,
  report: Report,
): Map<string, string> {
  const { risks, duplicates, malformed } = matrixRiskRows(
    root,
    new Map([...catalog].map(([id, op]) => [id, op.kind])),
  );
  for (const row of malformed)
    report({
      problem: `the verification matrix has an operation row that is not in the form of its operation id, catalog kind and risk class: ${row}`,
      remedy: "Write the row as | `OP-X-NN` `kind` | class | ... | ... |.",
    });
  for (const id of duplicates)
    report({
      problem: `the verification matrix lists ${id} more than once`,
      remedy: "Keep one row per operation.",
    });
  return risks;
}

function checkOperations(
  root: string,
  index: HubModelIndex,
  report: Report,
): void {
  const catalog = new Map(readCatalogOperations(root).map((op) => [op.id, op]));
  const risks = reportMatrixRows(root, catalog, report);
  for (const problem of inventoryProblems(root))
    report({
      problem,
      remedy:
        "Make the catalog headings and the machine-checked registry list the same operations and kinds.",
    });
  const rules = new Map(index.rules.map((r) => [r.id, r]));
  const indexed = indexOperations(index, report);
  for (const op of catalog.values()) {
    if (!indexed.has(op.id))
      report({
        problem: `catalog operation ${op.id} (${op.kind}) is not classified`,
        remedy: "Add it as modeled, not-modeled or deferred.",
      });
    if (!/^[A-D]$/.test(risks.get(op.id) ?? ""))
      report({
        problem: `catalog operation ${op.id} has no valid risk class (A to D) in the verification matrix`,
        remedy:
          "Give the operation exactly one matrix row with a class from A to D.",
      });
  }
  for (const entry of indexed.values()) {
    const op = catalog.get(entry.id);
    if (op === undefined)
      report({
        problem: `indexed operation ${entry.id} is not in the catalog (removed or renamed)`,
        remedy:
          "Replace or retire the entry; a removed obligation needs a replacement.",
      });
    else checkOperationEntry(entry, op, risks.get(entry.id), rules, report);
  }
  checkTransitionOperations(index, indexed, report);
}

/** Every static problem of the index against the models, the catalog, the
    verification matrix and the document's list of required rules. */
export function staticFindings(root: string, index: HubModelIndex): Finding[] {
  const findings: Finding[] = [];
  const report = reporter(findings, INDEX_PATH);
  const ids = new Set<string>();
  for (const rule of index.rules) {
    if (ids.has(rule.id))
      report({
        problem: `rule ${rule.id} is indexed twice`,
        remedy: "Keep one entry.",
      });
    ids.add(rule.id);
    checkRule(root, rule, report);
  }
  checkRequiredRules(root, index, report);
  checkOperations(root, index, report);
  return findings;
}
