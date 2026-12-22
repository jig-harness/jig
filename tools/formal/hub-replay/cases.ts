// The recorded cases every replay layer decides: the Lean model's scenarios and
// seeded-fault controls from formal/vectors/hub-admission.json. A replay layer
// takes a case's initial state and events, answers each event, and is compared
// with the decision and state the Lean model recorded for that step.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseHubAdmissionVectors } from "../hub-admission-parse.ts";
import type {
  HubControl,
  HubDecision,
  HubEvent,
  StateSummary,
} from "../hub-admission-types.ts";
import { sha256 } from "../hub-models/catalog-ops.ts";

/** A replay input that is missing or inconsistent. */
export class ReplayCaseError extends Error {
  readonly code = "replay-case-invalid";
}

export const VECTORS_PATH = "formal/vectors/hub-admission.json";

export type ReplayFault = "none" | HubControl["fault"];

export interface ReplayStep {
  event: HubEvent;
  decision: HubDecision;
  state: StateSummary;
}

export interface ReplayCase {
  name: string;
  fault: ReplayFault;
  initial: StateSummary;
  steps: ReplayStep[];
}

/** Canonical JSON: object keys sorted at every depth, arrays in order. A number
    JSON has no word for keeps its name, so it never reads as null. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === "number" && !Number.isFinite(value))
    return String(value);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => [key, sortKeys(entry)]),
  );
}

/** The digest that stands for one step's decision and resulting state. */
export function stepDigest(decision: HubDecision, state: StateSummary): string {
  return sha256(canonicalJson({ decision, state }));
}

/** The digest of what the cases ask: names, faults, initial states and events.
    Decisions and resulting states are answers, so they are left out. */
export function casesDigest(cases: readonly ReplayCase[]): string {
  return sha256(
    canonicalJson(
      cases.map((entry) => ({
        name: entry.name,
        fault: entry.fault,
        initial: entry.initial,
        events: entry.steps.map((step) => step.event),
      })),
    ),
  );
}

/** The cases, when each has a name of its own: the archive, the recording and
    the command that reproduces a case all find it by name. */
export function distinctCases(cases: ReplayCase[]): ReplayCase[] {
  const names = new Set<string>();
  for (const { name } of cases) {
    if (names.has(name))
      throw new ReplayCaseError(`Two recorded cases are named ${name}`);
    names.add(name);
  }
  return cases;
}

/** Scenarios first, then the seeded-fault controls, in file order. */
export function loadReplayCasesSync(root: string): ReplayCase[] {
  const raw: unknown = JSON.parse(
    readFileSync(join(root, VECTORS_PATH), "utf8"),
  );
  const vectors = parseHubAdmissionVectors(raw);
  return distinctCases([
    ...vectors.scenarios.map((scenario) => ({
      name: scenario.name,
      fault: "none" as const,
      initial: scenario.initial,
      steps: scenario.steps,
    })),
    ...vectors.negativeControls.map((control) => ({
      name: control.name,
      fault: control.fault,
      initial: control.initial,
      steps: control.steps,
    })),
  ]);
}

export async function loadReplayCases(root: string): Promise<ReplayCase[]> {
  return loadReplayCasesSync(root);
}

/** The fault-free case with the same initial state and events as a faulty
    control: what the model must have decided without the fault. */
export function safeCaseFor(
  control: ReplayCase,
  cases: readonly ReplayCase[],
): ReplayCase {
  const shape = (entry: ReplayCase) =>
    canonicalJson({
      initial: entry.initial,
      events: entry.steps.map((step) => step.event),
    });
  const wanted = shape(control);
  const match = cases.find(
    (entry) => entry.fault === "none" && shape(entry) === wanted,
  );
  if (!match)
    throw new ReplayCaseError(
      `No fault-free case shares the initial state and events of ${control.name}`,
    );
  return match;
}
