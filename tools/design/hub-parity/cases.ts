/**
 * Load, validate and run the parity cases in design/hub-parity/cases/. A
 * case is a portable scenario: a synthetic history under a controlled clock,
 * explicit enrollment, isolated receivers, the released plugin's recorded
 * baseline and the differences the cutover is expected to show.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../../lib/record.ts";
import {
  compare,
  DIFFERENCE_CLASSES,
  type Difference,
  SANDBOX_PREFIX,
} from "./compare.ts";
import {
  DIMENSIONS,
  type Enrollment,
  type Event,
  type Faults,
  type Outcome,
  type Prior,
  runModel,
  TASKS,
} from "./model.ts";

export const CASE_KINDS = [
  "workflow",
  "startup-clean",
  "startup-overlap",
  "replay",
] as const;

export interface Case {
  id: string;
  title: string;
  kind: (typeof CASE_KINDS)[number];
  clock: string;
  enrollment: Enrollment;
  prior?: Prior;
  events: Event[];
  baseline: Outcome;
  differences: Difference[];
}

const CASE_KEYS = new Set([
  "id",
  "title",
  "kind",
  "clock",
  "enrollment",
  "prior",
  "events",
  "baseline",
  "differences",
]);
const EVENT_TYPES = new Set([
  "observe",
  "grant",
  "fence",
  "settle",
  "fleet",
  "hub",
  "lose-reply",
  "crash",
  "expect",
]);

/** Text a case must never carry: credentials, or a production forge or tracker. */
const PRODUCTION = [
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_/,
  /lin_api_/,
  /xox[abpr]-/,
  /Bearer\s/i,
  /api\.github\.com|github\.com\/|\.atlassian\.net|linear\.app/,
];

function issues(c: Case, text: string): string[] {
  const found: string[] = [];
  for (const key of Object.keys(c))
    if (!CASE_KEYS.has(key))
      found.push(
        `unknown field ${key}: a case starts from enrollment and source observations alone`,
      );
  for (const pattern of PRODUCTION)
    if (pattern.test(text))
      found.push(`carries production text matching ${pattern}`);
  if (!(CASE_KINDS as readonly string[]).includes(c.kind))
    found.push(`unknown kind ${c.kind}`);
  if (Number.isNaN(Date.parse(c.clock))) found.push("clock is not a timestamp");
  for (const target of c.enrollment.targets) {
    if (!target.id.startsWith("sandbox/"))
      found.push(`target ${target.id} is not a sandbox target`);
    if (!target.receiver.startsWith(SANDBOX_PREFIX))
      found.push(
        `target ${target.id} sends to ${target.receiver}, not an isolated receiver`,
      );
  }
  let last = 0;
  for (const event of c.events) {
    if (!EVENT_TYPES.has(event.type)) found.push(`unknown event ${event.type}`);
    if (event.at < last)
      found.push(`event at ${event.at}s runs the clock backwards`);
    last = event.at;
    if (
      event.type === "observe" &&
      !(TASKS as readonly string[]).includes(event.task)
    )
      found.push(`unknown task ${event.task}`);
  }
  for (const d of c.differences) {
    if (!(DIFFERENCE_CLASSES as readonly string[]).includes(d.class))
      found.push(`difference ${d.id} has unknown class ${d.class}`);
    if (!(DIMENSIONS as readonly string[]).includes(d.dimension))
      found.push(`difference ${d.id} has unknown dimension ${d.dimension}`);
    if (!d.reason) found.push(`difference ${d.id} gives no reason`);
  }
  if (c.kind === "startup-overlap") {
    const p = c.prior;
    if (
      !p ||
      p.writers.length === 0 ||
      p.holds.length === 0 ||
      p.uncertain.length === 0
    )
      found.push(
        "an overlap case needs a prior writer, an active hold and an uncertain effect",
      );
  } else if (c.prior)
    found.push(`a ${c.kind} case inherits nothing from a prior writer`);
  return found;
}

function isCase(value: unknown): value is Case {
  if (!isRecord(value)) return false;
  const { enrollment, baseline } = value;
  return (
    ["id", "title", "kind", "clock"].every(
      (k) => typeof value[k] === "string",
    ) &&
    isRecord(enrollment) &&
    Array.isArray(enrollment.targets) &&
    isRecord(enrollment.grants) &&
    Array.isArray(value.events) &&
    Array.isArray(value.differences) &&
    isRecord(baseline) &&
    DIMENSIONS.every((d) => Array.isArray(baseline[d]))
  );
}

const NOT_A_CASE: Case = {
  id: "",
  title: "",
  kind: "replay",
  clock: "",
  enrollment: { targets: [], grants: {} },
  events: [],
  baseline: {
    work: [],
    blockers: [],
    decisions: [],
    receipts: [],
    effects: [],
  },
  differences: [],
};

export function parseCase(text: string): { case: Case; problems: string[] } {
  const parsed: unknown = JSON.parse(text);
  if (!isCase(parsed))
    return { case: NOT_A_CASE, problems: ["is not a parity case"] };
  return { case: parsed, problems: issues(parsed, text) };
}

export function loadCases(
  dir: string,
): Map<string, { case: Case; problems: string[] }> {
  const cases = new Map<string, { case: Case; problems: string[] }>();
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()) {
    const loaded = parseCase(readFileSync(join(dir, file), "utf8"));
    if (`${loaded.case.id}.json` !== file)
      loaded.problems.push(`${file} holds case ${loaded.case.id}`);
    cases.set(loaded.case.id, loaded);
  }
  return cases;
}

/** Replay a case through the reference model (or a faulted one) and hold it against its baseline. */
export function runCase(c: Case, faults: Faults = {}): string[] {
  const run = runModel(
    {
      enrollment: c.enrollment,
      ...(c.prior ? { prior: c.prior } : {}),
      events: c.events,
    },
    faults,
  );
  const receivers = c.enrollment.targets.map((t) => t.receiver);
  return [
    ...run.failures,
    ...compare(
      c.baseline,
      run.outcome,
      c.differences,
      run.deliveries,
      receivers,
    ),
  ];
}

/** The replay conditions the cases must cover between them. */
export const REQUIRED_FEATURES = [
  "clean-startup",
  "overlap-takeover",
  "lost-reply",
  "reordered-events",
  "narrower-grant",
  "stopped-fleet",
  "hub-outage",
  "pending-decision-recovery",
  "inventory-without-dispatchers",
] as const;

function narrows(c: Case): boolean {
  const grants = Object.fromEntries(
    Object.entries(c.enrollment.grants).map(([a, t]) => [a, new Set(t)]),
  );
  return c.events.some((event) => {
    if (event.type !== "grant") return false;
    const before = grants[event.actor] ?? new Set<string>();
    grants[event.actor] = new Set(event.targets);
    return [...before].some((t) => !event.targets.includes(t));
  });
}

function reorders(c: Case): boolean {
  const seen = new Map<string, number>();
  return c.events.some((event) => {
    if (event.type !== "observe") return false;
    const key = `${event.target}#${event.item}`;
    const late = (seen.get(key) ?? -1) > event.revision;
    seen.set(key, Math.max(seen.get(key) ?? -1, event.revision));
    return late;
  });
}

function recoversDecision(c: Case): boolean {
  const crash = c.events.findIndex((e) => e.type === "crash");
  if (crash < 0) return false;
  const asked = c.events
    .slice(0, crash)
    .some(
      (e) =>
        e.type === "observe" &&
        e.question !== undefined &&
        e.answer === undefined,
    );
  const answered = c.events
    .slice(crash)
    .some((e) => e.type === "observe" && e.answer !== undefined);
  return asked && answered;
}

function visibleWhileStopped(c: Case): boolean {
  let stopped = false;
  return c.events.some((event) => {
    if (event.type === "fleet") stopped = event.state === "stopped";
    return (
      stopped && event.type === "expect" && (event.visible ?? []).length > 0
    );
  });
}

/** The replay conditions one case exercises. */
export function features(c: Case): Set<string> {
  const found = new Set<string>();
  const has = (type: string) => c.events.some((e) => e.type === type);
  if (c.kind === "startup-clean") found.add("clean-startup");
  if (c.kind === "startup-overlap" && has("fence") && has("settle"))
    found.add("overlap-takeover");
  if (has("lose-reply")) found.add("lost-reply");
  if (reorders(c)) found.add("reordered-events");
  if (narrows(c)) found.add("narrower-grant");
  if (c.events.some((e) => e.type === "fleet" && e.state === "stopped"))
    found.add("stopped-fleet");
  if (visibleWhileStopped(c)) found.add("inventory-without-dispatchers");
  if (c.events.some((e) => e.type === "hub" && e.state === "down"))
    found.add("hub-outage");
  if (recoversDecision(c)) found.add("pending-decision-recovery");
  return found;
}
