// Runs the Quint decision model (formal/quint/replay/hubAdmission.qnt) over the
// replay cases and compares its decisions and states with the Lean model's.
// One `quint run` walks every case; the ITF trace it writes is converted to
// the decision and state shape of formal/vectors/hub-admission.json.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { isRecord } from "../../../lib/record.ts";
import type { HubDecision, StateSummary } from "../hub-admission-types.ts";
import { loadIndex } from "../hub-models/index-file.ts";
import { canonicalJson, type ReplayCase } from "./cases.ts";
import {
  caseLiteral,
  QuintReplayError,
  readDecision,
  readState,
} from "./quint-encode.ts";

export { QuintReplayError } from "./quint-encode.ts";

export const MODEL_PATH = "formal/quint/replay/hubAdmission.qnt";
export const MODEL_MODULE = "hubAdmissionDriver";
const TIMEOUT_MS = 120_000;
const SEED = "42";

export interface QuintStep {
  decision: HubDecision;
  state: StateSummary;
}

export interface QuintReplay {
  version: string;
  elapsedMs: number;
  /** Steps per case, in the order the cases were given. */
  cases: QuintStep[][];
}

export interface Disagreement {
  case: string;
  step: number;
  event: ReplayCase["steps"][number]["event"];
  facet: "decision" | "state";
  lean: unknown;
  quint: unknown;
}

/** The pinned Quint version from the hub model index. */
export function pinnedQuintVersion(root: string): string {
  const loaded = loadIndex(root);
  if (!loaded.index)
    throw new QuintReplayError(
      "quint-input-invalid",
      loaded.problems.join("\n"),
    );
  return loaded.index.tools.quint;
}

/** The temporary module: the cases, fed to the model's driver. */
export function driverSource(
  cases: readonly ReplayCase[],
  modelImport: string,
): string {
  return [
    "module replayRun {",
    "  import hubAdmissionDriver(cases = [",
    `    ${cases.map(caseLiteral).join(",\n    ")}`,
    `  ]).* from ${JSON.stringify(modelImport)}`,
    "}",
    "",
  ].join("\n");
}

function checkCases(cases: readonly ReplayCase[]): number {
  if (cases.length === 0)
    throw new QuintReplayError("quint-input-invalid", "No cases to replay");
  for (const entry of cases)
    if (entry.steps.length === 0)
      throw new QuintReplayError(
        "quint-input-invalid",
        `The case ${entry.name} has no steps`,
      );
  return cases.reduce((n, entry) => n + entry.steps.length, 0);
}

/** Split the states of an ITF trace into per-case steps; any skipped, extra or
    out-of-order step is an error. */
export function stepsFromTrace(
  trace: unknown,
  cases: readonly ReplayCase[],
): QuintStep[][] {
  const total = checkCases(cases);
  const states = isRecord(trace) ? trace.states : undefined;
  if (!Array.isArray(states) || states.length === 0)
    throw new QuintReplayError(
      "quint-trace-invalid",
      "The Quint trace is empty",
    );
  if (states.length !== total + 1)
    throw new QuintReplayError(
      "quint-trace-invalid",
      `The Quint trace has ${states.length - 1} steps; the cases have ${total}`,
    );
  const out: QuintStep[][] = cases.map(() => []);
  let k = 1;
  for (const [ci, entry] of cases.entries())
    for (let si = 0; si < entry.steps.length; si++, k++)
      out[ci]?.push(readTraceStep(states[k], ci, si, entry.name));
  return out;
}

/** The driver's variables in one ITF state, whatever instance prefix Quint
    gave their names. */
function driverVariables(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isRecord(raw)) return out;
  for (const [key, value] of Object.entries(raw))
    out[key.slice(key.lastIndexOf(":") + 1)] = value;
  return out;
}

function readTraceStep(
  raw: unknown,
  ci: number,
  si: number,
  name: string,
): QuintStep {
  const state = driverVariables(raw);
  const at = (v: unknown) =>
    isRecord(v) && typeof v["#bigint"] === "string" ? Number(v["#bigint"]) : v;
  if (at(state.caseIndex) !== ci || at(state.stepIndex) !== si)
    throw new QuintReplayError(
      "quint-trace-invalid",
      `The Quint trace skipped or repeated a step before ${name} step ${si}`,
    );
  return {
    decision: readDecision(state.lastDecision),
    state: readState(state.model),
  };
}

/** Why a finished Quint process gave no answer: its time ran out, a signal
    ended it, or it exited with an error. */
export function exitFailure(
  child: {
    exitCode: number | null;
    signalCode?: string | number | null | undefined;
    exitedDueToTimeout?: boolean | undefined;
  },
  log: string,
): QuintReplayError | undefined {
  if (child.exitedDueToTimeout)
    return new QuintReplayError(
      "quint-timeout",
      `Quint did not finish within ${TIMEOUT_MS} ms\n${log}`,
    );
  if (child.exitCode === 0) return undefined;
  const ended =
    child.exitCode === null
      ? `was ended by the signal ${child.signalCode ?? "unknown"}`
      : `exited with ${child.exitCode}`;
  return new QuintReplayError("quint-run-failed", `Quint ${ended}\n${log}`);
}

async function runInScratch(
  root: string,
  cases: readonly ReplayCase[],
  scratch: string,
): Promise<QuintReplay> {
  const total = checkCases(cases);
  const version = pinnedQuintVersion(root);
  const model = join(root, MODEL_PATH).replace(/\.qnt$/, "");
  const source = join(scratch, "replayRun.qnt");
  const itf = join(scratch, "trace.itf.json");
  await Bun.write(source, driverSource(cases, relative(scratch, model)));
  const start = performance.now();
  const child = Bun.spawnSync(
    [
      "bunx",
      "--package",
      `@informalsystems/quint@${version}`,
      "quint",
      "run",
      source,
      "--main=replayRun",
      "--backend=typescript",
      "--max-samples=1",
      `--max-steps=${total}`,
      `--seed=${SEED}`,
      `--out-itf=${itf}`,
      "--verbosity=1",
    ],
    { cwd: scratch, stdout: "pipe", stderr: "pipe", timeout: TIMEOUT_MS },
  );
  const log = `${child.stdout.toString()}\n${child.stderr.toString()}`.trim();
  const failure = exitFailure(child, log);
  if (failure) throw failure;
  const file = Bun.file(itf);
  if (!(await file.exists()))
    throw new QuintReplayError("quint-trace-invalid", `No trace\n${log}`);
  return {
    version,
    elapsedMs: Math.round(performance.now() - start),
    cases: stepsFromTrace(await file.json(), cases),
  };
}

/** One fresh Quint run over every case. */
export async function runQuintReplay(
  root: string,
  cases: readonly ReplayCase[],
): Promise<QuintReplay> {
  const scratch = mkdtempSync(join(tmpdir(), "jig-quint-replay-"));
  try {
    return await runInScratch(resolve(root), cases, scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Every step where Quint and Lean differ, decision and state separately. */
export function compareModels(
  lean: readonly ReplayCase[],
  quint: readonly (readonly QuintStep[])[],
): Disagreement[] {
  const found: Disagreement[] = [];
  for (const [ci, entry] of lean.entries())
    for (const [si, step] of entry.steps.entries()) {
      const other = quint[ci]?.[si];
      const base = { case: entry.name, step: si, event: step.event };
      if (
        !other ||
        canonicalJson(other.decision) !== canonicalJson(step.decision)
      )
        found.push({
          ...base,
          facet: "decision",
          lean: step.decision,
          quint: other?.decision ?? null,
        });
      if (!other || canonicalJson(other.state) !== canonicalJson(step.state))
        found.push({
          ...base,
          facet: "state",
          lean: step.state,
          quint: other?.state ?? null,
        });
    }
  return found;
}

/** The values two JSON containers hold under the same key, with the path to
    each; empty when either is not a container of the same shape. */
function children(
  left: unknown,
  right: unknown,
  path: string,
): [unknown, unknown, string][] {
  if (Array.isArray(left) && Array.isArray(right))
    return Array.from(
      { length: Math.max(left.length, right.length) },
      (_, i) => [left[i], right[i], `${path}[${i}]`],
    );
  if (isRecord(left) && isRecord(right))
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].map(
      (key) => [left[key], right[key], path ? `${path}.${key}` : key],
    );
  return [];
}

/** The first place two JSON values differ, as `path: left != right`. */
export function firstDifference(
  left: unknown,
  right: unknown,
  path = "",
): string | null {
  if (canonicalJson(left) === canonicalJson(right)) return null;
  for (const [a, b, at] of children(left, right, path)) {
    const found = firstDifference(a, b, at);
    if (found) return found;
  }
  return `${path || "value"}: ${JSON.stringify(left)} != ${JSON.stringify(right)}`;
}
