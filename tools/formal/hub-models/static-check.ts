import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "../../../lib/findings.ts";
import {
  type CatalogOperation,
  readCatalogOperations,
  sha256,
} from "./catalog-ops.ts";
import type { HubModelIndex, OperationEntry, Rule } from "./index-types.ts";
import { readQuintSource } from "./quint-source.ts";

export const INDEX_PATH = "formal/hub/index.json";
const RULE = "hub-models";
const VERIFICATION_DOC = "design/hub-verification.md";
const MATRIX_DOC = "design/hub-protocol/verification-matrix.md";
const ISSUE = /^#\d+$/;

type Report = (finding: Omit<Finding, "rule">) => void;

const HOW_TO_REGENERATE =
  "Edit formal/hub/index.json, then run `bun tools/formal/check-hub-models.ts --write`.";

function reporter(findings: Finding[], file: string): Report {
  return (finding) => findings.push({ rule: RULE, file, ...finding });
}

/** The required rules: each row of the doc's table of boundaries, with the
    deliberate fault its check must catch. */
export function requiredRules(
  root: string,
): { boundary: string; fault: string }[] {
  const text = readFileSync(join(root, VERIFICATION_DOC), "utf8");
  const start = text.indexOf("## Which rules to prove");
  const end = text.indexOf("\n## ", start + 1);
  const rows: { boundary: string; fault: string }[] = [];
  for (const line of text.slice(start, end).split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    const boundary = /^\[([^\]]+)\]/.exec(cells[1] ?? "")?.[1];
    const fault = cells[3];
    if (boundary !== undefined && fault !== undefined && fault !== "")
      rows.push({ boundary, fault });
  }
  return rows;
}

/** The risk class of each operation in the verification matrix. */
export function matrixRisks(root: string): Map<string, string> {
  const text = readFileSync(join(root, MATRIX_DOC), "utf8");
  const risks = new Map<string, string>();
  for (const match of text.matchAll(
    /^\| `(OP-[A-Z]+-\d{2})` `[^`]+` \| ([A-D]) \|/gm,
  )) {
    const [, id, risk] = match;
    if (id !== undefined && risk !== undefined) risks.set(id, risk);
  }
  return risks;
}

function checkRequiredRules(
  root: string,
  index: HubModelIndex,
  report: Report,
): void {
  for (const row of requiredRules(root)) {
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
  const listed = new Set(rule.transitions.map((t) => t.action));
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

function checkProof(root: string, rule: Rule, report: Report): void {
  if (rule.proof.status !== "proved") return;
  const theorems = rule.proof.theorems ?? [];
  const lean = leanSources(root);
  for (const theorem of theorems)
    if (!new RegExp(`\\b(?:theorem|lemma)\\s+${theorem}\\b`).test(lean))
      report({
        problem: `rule ${rule.id}: proof ${theorem} is not declared under formal/`,
        remedy: "Name an existing theorem.",
      });
  if (theorems.length === 0)
    report({
      problem: `rule ${rule.id}: a proved rule lists no theorem`,
      remedy: "List the theorem names.",
    });
}

function checkReplay(root: string, rule: Rule, report: Report): void {
  if (rule.replay.status !== "ready") return;
  for (const path of [rule.replay.adapter, ...(rule.replay.tests ?? [])])
    if (path === undefined || !existsSync(join(root, path)))
      report({
        problem: `rule ${rule.id}: replay reference ${path ?? "(adapter)"} does not exist`,
        remedy: "Name the adapter and tests that replay the traces.",
      });
}

function checkObligations(root: string, rule: Rule, report: Report): void {
  for (const [name, obligation] of [
    ["proof", rule.proof],
    ["replay", rule.replay],
  ] as const)
    if (obligation.status === "planned" && !ISSUE.test(obligation.issue ?? ""))
      report({
        problem: `rule ${rule.id}: planned ${name} names no issue`,
        remedy: "Name the issue that delivers it, as #NNNN.",
      });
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
    const source = readQuintSource(text);
    checkTransitions(rule, source.actions, report);
    checkProperties(rule, source, report);
  }
  checkObligations(root, rule, report);
}

function checkOperationEntry(
  entry: OperationEntry,
  catalog: CatalogOperation,
  risk: string | undefined,
  rules: ReadonlyMap<string, Rule>,
  report: Report,
): void {
  const where = `operation ${entry.id}`;
  if (entry.version !== catalog.version)
    report({
      problem: `${where}: index records version ${entry.version}, catalog has ${catalog.version}`,
      remedy: `Review the models, then ${HOW_TO_REGENERATE}`,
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
  for (const id of entry.rules) {
    const rule = rules.get(id);
    if (rule === undefined)
      report({
        problem: `${where}: names unknown rule ${id}`,
        remedy: "Name an indexed rule.",
      });
    else if (!rule.transitions.some((t) => t.operations.includes(entry.id)))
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
      for (const id of t.operations)
        if (!indexed.get(id)?.rules.includes(rule.id))
          report({
            problem: `rule ${rule.id}: transition ${t.action} models ${id}, which does not list the rule`,
            remedy: "List the rule on the operation.",
          });
}

function checkOperations(
  root: string,
  index: HubModelIndex,
  report: Report,
): void {
  const catalog = new Map(readCatalogOperations(root).map((op) => [op.id, op]));
  const risks = matrixRisks(root);
  const rules = new Map(index.rules.map((r) => [r.id, r]));
  const indexed = indexOperations(index, report);
  for (const op of catalog.values())
    if (!indexed.has(op.id))
      report({
        problem: `catalog operation ${op.id} (${op.kind}) is not classified`,
        remedy: "Add it as modeled, not-modeled or deferred.",
      });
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
