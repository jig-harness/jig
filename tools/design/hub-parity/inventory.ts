/**
 * The completeness check for the hosted hub's workflow parity
 * (design/hub-parity/README.md): derive every workflow this tree supports
 * (the plugin's skills, agents and hooks, and the standalone harness's `jig`
 * commands), then require each to have exactly one inventory entry that
 * maps it to reproducible cases or to an explicit design retirement, and
 * require every case to pass.
 */
import { personEnv } from "../../../packages/harness/src/agent-env.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../lib/record.ts";
import { collectAnchors } from "../hub-protocol-anchors.ts";
import {
  type Case,
  features,
  loadCases,
  REQUIRED_FEATURES,
  runCase,
} from "./cases.ts";
import type { Event } from "./model.ts";
import {
  capturedWorkflows,
  isObservedChange,
  type ObservedChange,
  releaseProblems,
} from "./baseline.ts";
import { type JigRunner, listWorkflows } from "./release.ts";
import { replayProblems, unlistedDeletions } from "./replay.ts";
import { reviewProblems } from "./review.ts";
import { timed, type Timing } from "./timing.ts";

export interface Workflow {
  id: string;
  catalogRow?: string;
  entryPoint: string;
  inputs: string;
  result: string;
  failures: string[];
  duties: string[];
  evidence: string;
  arguments?: string[];
  observedChanges?: ObservedChange[];
  cases?: string[];
  retirement?: string;
  retiredMechanism?: string;
}

const CATALOG = "design/hub-protocol/catalog.md";
const PARITY_HEADING = "## Complete surviving dispatcher-action parity mapping";
const RETIREMENT_HEADING = "## Explicit cutover retirements";

/** First cells of the table under one of the protocol catalog's headings. */
function catalogRows(root: string, heading = PARITY_HEADING): string[] {
  const text = readFileSync(join(root, CATALOG), "utf8");
  const section = text.slice(text.indexOf(heading));
  const end = section.indexOf("\n## ", 1);
  return (end > 0 ? section.slice(0, end) : section)
    .split("\n")
    .filter((line) => line.startsWith("| "))
    .slice(2)
    .map((line) => (line.split(" | ")[0] ?? "").slice(2).trim());
}

/** The harness program's source in a tree: the `jig` command of this tree. */
const HARNESS_MAIN = "packages/harness/src/main.ts";

/** Runs this tree's `jig` command, the standalone harness's source, from the repository root. */
function treeRunner(root: string): JigRunner {
  return (args) => {
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", HARNESS_MAIN, ...args],
      {
        env: personEnv(process.env),
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return {
      exit: result.exitCode ?? 1,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    };
  };
}

/** Every workflow this tree supports (its plugin and its `jig` command), by inventory id; null when its commands cannot be listed. */
export function releasedWorkflows(root: string): string[] | null {
  return listWorkflows(join(root, "plugin"), treeRunner(root));
}

function fieldProblems(w: Workflow): string[] {
  const fields = ["entryPoint", "inputs", "result", "evidence"] as const;
  return [
    ...fields
      .filter((field) => !w[field])
      .map((field) => `${w.id}: no ${field}`),
    ...(w.failures.length === 0 ? [`${w.id}: no failure cases`] : []),
  ];
}

function retirementProblems(root: string, w: Workflow): string[] {
  if (w.retirement === undefined) return [];
  const mechanism = w.retiredMechanism ?? "";
  if (!catalogRows(root, RETIREMENT_HEADING).includes(mechanism))
    return [
      `${w.id}: its retirement names no row of ${CATALOG}'s cutover retirements`,
    ];
  const [path = "", anchor = ""] = w.retirement.split("#");
  const file = join(root, path);
  const exists =
    existsSync(file) && collectAnchors(file, new Map()).has(anchor);
  return exists
    ? []
    : [`${w.id}: retirement ${w.retirement} names no design section`];
}

function entryProblems(
  root: string,
  w: Workflow,
  cases: Map<string, unknown>,
): string[] {
  const mapped = (w.cases?.length ?? 0) > 0;
  return [
    ...fieldProblems(w),
    ...(mapped === (w.retirement !== undefined)
      ? [`${w.id}: map it to cases or to a retirement, exactly one of the two`]
      : []),
    ...(w.cases ?? [])
      .filter((id) => !cases.has(id))
      .map((id) => `${w.id}: case ${id} does not exist`),
    ...retirementProblems(root, w),
  ];
}

function releaseCoverage(
  ids: string[],
  released: string[],
  captured: Set<string>,
): string[] {
  return [
    ...ids
      .filter((id, i) => ids.indexOf(id) !== i)
      .map((id) => `${id} is listed twice`),
    ...released
      .filter((id) => !ids.includes(id))
      .map((id) => `${id} is supported by the release but has no parity entry`),
    ...ids
      .filter(
        (id) =>
          !id.startsWith("dispatcher:") &&
          !released.includes(id) &&
          !captured.has(id),
      )
      .map((id) => `${id} is not a workflow of the tree or a captured release`),
  ];
}

function catalogCoverage(root: string, workflows: Workflow[]): string[] {
  const dispatcher = workflows.filter((w) => w.id.startsWith("dispatcher:"));
  const rows = catalogRows(root);
  return [
    ...rows
      .filter(
        (row) => dispatcher.filter((w) => w.catalogRow === row).length !== 1,
      )
      .map(
        (row) => `dispatcher action "${row}" needs exactly one parity entry`,
      ),
    ...dispatcher
      .filter((w) => !rows.includes(w.catalogRow ?? ""))
      .map((w) => `${w.id} names no row of ${CATALOG}'s parity mapping`),
  ];
}

function coverage(
  root: string,
  parityDir: string,
  workflows: Workflow[],
): string[] {
  let released: string[] | null;
  try {
    released = releasedWorkflows(root);
  } catch (error) {
    return [error instanceof Error ? error.message : String(error)];
  }
  if (released === null) return ["this tree's jig --help would not print"];
  return [
    ...releaseCoverage(
      workflows.map((w) => w.id),
      released,
      capturedWorkflows(parityDir),
    ),
    ...unlistedDeletions(parityDir, workflows, released),
    ...catalogCoverage(root, workflows),
  ];
}

const tagsOf = (event: Event): string[] =>
  event.type === "exercise" ? [event.workflow] : (event.via ?? []);

/** Each workflow is exercised by a tagged event in every case it maps to, and every tag names such a mapping. */
function viaProblems(
  workflows: Workflow[],
  cases: Map<string, { case: Case; problems: string[] }>,
): string[] {
  const tagged = (id: string) =>
    new Set(cases.get(id)?.case.events.flatMap(tagsOf) ?? []);
  const mapped = workflows.flatMap((w) =>
    (w.cases ?? []).map((id) => ({ workflow: w.id, id })),
  );
  return [
    ...mapped
      .filter(({ workflow, id }) => cases.has(id) && !tagged(id).has(workflow))
      .map(
        ({ workflow, id }) =>
          `${workflow}: case ${id} has no event exercising it`,
      ),
    ...[...cases.keys()].flatMap((id) =>
      [...tagged(id)]
        .filter((w) => !mapped.some((m) => m.workflow === w && m.id === id))
        .map((w) => `case ${id}: tags ${w}, which does not map to it`),
    ),
  ];
}

function caseProblems(
  cases: Map<string, { case: Case; problems: string[] }>,
  timings: Timing[] | undefined,
): string[] {
  const found: string[] = [];
  const covered = new Set<string>();
  for (const [id, loaded] of cases) {
    for (const problem of loaded.problems) found.push(`case ${id}: ${problem}`);
    const failures = timed(`workflow/${id}`, timings, () =>
      runCase(loaded.case),
    );
    for (const failure of failures) found.push(`case ${id}: ${failure}`);
    for (const feature of features(loaded.case)) covered.add(feature);
  }
  for (const feature of REQUIRED_FEATURES)
    if (!covered.has(feature)) found.push(`no case exercises ${feature}`);
  return found;
}

/** Every declared result, duty and failure is exercised by an asserted event in a mapped case. */
function exerciseProblems(
  workflows: Workflow[],
  cases: Map<string, { case: Case; problems: string[] }>,
): string[] {
  const found: string[] = [];
  for (const w of workflows) {
    if (!w.cases?.length) continue;
    const exercises = w.cases.flatMap(
      (id) =>
        cases
          .get(id)
          ?.case.events.filter(
            (e) => e.type === "exercise" && e.workflow === w.id,
          ) ?? [],
    );
    const asserted = (duty: string, outcome: string, result: string) =>
      exercises.some(
        (e) =>
          e.type === "exercise" &&
          e.duty === duty &&
          e.outcome === outcome &&
          e.result === result,
      );
    if (!asserted("result", "ok", w.result))
      found.push(`${w.id}: no case asserts its result`);
    for (const failure of w.failures)
      if (!asserted("failure", "failed", failure))
        found.push(`${w.id}: no case asserts its failure "${failure}"`);
    for (const duty of w.duties)
      if (!asserted("duty", "ok", duty))
        found.push(`${w.id}: no case asserts its duty "${duty}"`);
  }
  return found;
}

const optional = (value: unknown, check: (v: unknown) => boolean) =>
  value === undefined || check(value);
const isString = (value: unknown) => typeof value === "string";

function isWorkflow(value: unknown): value is Workflow {
  if (!isRecord(value)) return false;
  const required = ["id", "entryPoint", "inputs", "result", "evidence"];
  return [
    required.every((k) => isString(value[k])),
    Array.isArray(value.failures),
    Array.isArray(value.duties),
    optional(value.cases, Array.isArray),
    optional(value.retirement, isString),
    optional(value.catalogRow, isString),
    optional(value.arguments, (v) => Array.isArray(v) && v.every(isString)),
    optional(
      value.observedChanges,
      (v) => Array.isArray(v) && v.every(isObservedChange),
    ),
    optional(value.retiredMechanism, isString),
  ].every(Boolean);
}

export function isInventory(
  value: unknown,
): value is { workflows: Workflow[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.workflows) &&
    value.workflows.every(isWorkflow)
  );
}

/** Every reason the parity record is incomplete or a case fails; empty when it holds. */
export function verifyHubParity(
  root: string,
  parityDir = join(root, "design", "hub-parity"),
  timings?: Timing[],
): string[] {
  const record: unknown = JSON.parse(
    readFileSync(join(parityDir, "workflows.json"), "utf8"),
  );
  if (!isInventory(record))
    return ["workflows.json is not a workflow inventory"];
  const { workflows } = record;
  const cases = loadCases(join(parityDir, "cases"));
  return [
    ...coverage(root, parityDir, workflows),
    ...releaseProblems(parityDir, workflows),
    ...replayProblems(parityDir, workflows),
    ...workflows.flatMap((w) => entryProblems(root, w, cases)),
    ...viaProblems(workflows, cases),
    ...exerciseProblems(workflows, cases),
    ...caseProblems(cases, timings),
    ...reviewProblems(join(parityDir, "review-cases"), timings),
  ];
}
