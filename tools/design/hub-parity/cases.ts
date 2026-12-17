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
/** The fields each part of a case may carry; anything else is refused. */
const EVENT_KEYS: Record<string, string[]> = {
  observe: [
    "target",
    "item",
    "revision",
    "task",
    "state",
    "blockedBy",
    "hold",
    "question",
    "answer",
  ],
  grant: ["actor", "targets"],
  fence: ["writer"],
  settle: ["effect", "outcome"],
  fleet: ["state"],
  hub: ["state"],
  "lose-reply": ["effect"],
  crash: [],
  expect: ["paused", "visible", "effects"],
};
const PART_KEYS: [string, (c: Case) => object[], string[]][] = [
  ["enrollment", (c) => [c.enrollment], ["targets", "grants"]],
  ["target", (c) => c.enrollment.targets, ["id", "receiver"]],
  [
    "prior",
    (c) => (c.prior ? [c.prior] : []),
    ["writers", "holds", "uncertain"],
  ],
  ["writer", (c) => c.prior?.writers ?? [], ["id", "targets"]],
  ["hold", (c) => c.prior?.holds ?? [], ["work"]],
  ["inherited effect", (c) => c.prior?.uncertain ?? [], ["effect", "work"]],
  [
    "difference",
    (c) => c.differences,
    ["dimension", "id", "class", "reason", "baseline", "candidate"],
  ],
];

/** Text a case must never carry: credentials, or a production forge or tracker. */
const PRODUCTION = [
  /gh[pousr]_[A-Za-z0-9]{20,}/,
  /github_pat_/,
  /lin_api_/,
  /xox[abpr]-/,
  /Bearer\s/i,
  /api\.github\.com|github\.com\/|\.atlassian\.net|linear\.app/,
];

/** A case's clock: the controlled start every event's second counts from. */
const UTC_SECOND = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const known = (list: readonly string[], value: string) => list.includes(value);

function shapeIssues(c: Case, text: string): string[] {
  return [
    ...Object.keys(c)
      .filter((key) => !CASE_KEYS.has(key))
      .map(
        (key) =>
          `unknown field ${key}: a case starts from enrollment and source observations alone`,
      ),
    ...PRODUCTION.filter((pattern) => pattern.test(text)).map(
      (pattern) => `carries production text matching ${pattern}`,
    ),
    ...(known(CASE_KINDS, c.kind) ? [] : [`unknown kind ${c.kind}`]),
    ...(UTC_SECOND.test(c.clock)
      ? []
      : ["clock is not a UTC timestamp to the second"]),
  ];
}

function targetIssues(c: Case): string[] {
  return c.enrollment.targets.flatMap((target) => [
    ...(target.id.startsWith("sandbox/")
      ? []
      : [`target ${target.id} is not a sandbox target`]),
    ...(target.receiver.startsWith(SANDBOX_PREFIX)
      ? []
      : [
          `target ${target.id} sends to ${target.receiver}, not an isolated receiver`,
        ]),
  ]);
}

const unknownKeys = (part: object, allowed: string[]) =>
  Object.keys(part).filter((key) => !allowed.includes(key));

/** Nested fields outside the case format, such as an imported identity or a legacy path. */
function partIssues(c: Case): string[] {
  return PART_KEYS.flatMap(([label, parts, allowed]) =>
    parts(c).flatMap((part) =>
      unknownKeys(part, allowed).map((key) => `unknown ${label} field ${key}`),
    ),
  );
}

function eventIssues(c: Case): string[] {
  return c.events.flatMap((event, index) => {
    const previous = c.events[index - 1]?.at ?? 0;
    const allowed = EVENT_KEYS[event.type];
    if (!allowed) return [`unknown event ${event.type}`];
    const asserts = ["paused", "visible", "effects"].some((k) => k in event);
    return [
      ...unknownKeys(event, ["type", "at", "via", ...allowed]).map(
        (key) => `unknown ${event.type} field ${key}`,
      ),
      ...(event.type === "expect" && !asserts
        ? [`expect at ${event.at}s asserts nothing`]
        : []),
      ...(event.at < previous
        ? [`event at ${event.at}s runs the clock backwards`]
        : []),
      ...(event.type === "observe" && !known(TASKS, event.task)
        ? [`unknown task ${event.task}`]
        : []),
    ];
  });
}

/** Each class of difference only where its condition holds. */
function classIssues(c: Case, d: Difference): string[] {
  const outage = c.events.some(
    (e) =>
      (e.type === "hub" && e.state === "down") ||
      (e.type === "fleet" && e.state === "stopped"),
  );
  const holds: Record<string, boolean> = {
    "earlier-visibility": d.baseline === null && d.candidate !== null,
    "targeted-not-discovery":
      d.candidate === null && d.id.startsWith("dispatch-tick:"),
    "outage-pause": outage,
  };
  return holds[d.class] === false
    ? [`difference ${d.id} is ${d.class} where that condition does not hold`]
    : [];
}

function differenceIssues(c: Case): string[] {
  return c.differences.flatMap((d) => [
    ...classIssues(c, d),
    ...(known(DIFFERENCE_CLASSES, d.class)
      ? []
      : [`difference ${d.id} has unknown class ${d.class}`]),
    ...(known(DIMENSIONS, d.dimension)
      ? []
      : [`difference ${d.id} has unknown dimension ${d.dimension}`]),
    ...(d.reason ? [] : [`difference ${d.id} gives no reason`]),
  ]);
}

/** Only an overlap case inherits from an earlier writer, and it inherits a writer, a hold and an uncertain effect. */
function priorIssues(c: Case): string[] {
  if (c.kind !== "startup-overlap")
    return c.prior
      ? [`a ${c.kind} case inherits nothing from a prior writer`]
      : [];
  const p = c.prior;
  const complete = [p?.writers, p?.holds, p?.uncertain].every(
    (list) => (list?.length ?? 0) > 0,
  );
  return complete
    ? []
    : [
        "an overlap case needs a prior writer, an active hold and an uncertain effect",
      ];
}

function issues(c: Case, text: string): string[] {
  return [
    ...shapeIssues(c, text),
    ...partIssues(c),
    ...targetIssues(c),
    ...eventIssues(c),
    ...differenceIssues(c),
    ...priorIssues(c),
  ];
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

/** Asserted pauses on the overlapping targets before the fence, and their release after the last settle. */
function holdsOverlapPause(c: Case): boolean {
  const targets = (c.prior?.writers ?? []).flatMap((w) => w.targets);
  const fence = c.events.findIndex((e) => e.type === "fence");
  const settled = c.events.findLastIndex((e) => e.type === "settle");
  const pausedAt = (e: Event) =>
    e.type === "expect" && e.paused !== undefined ? e.paused : null;
  const before = c.events
    .slice(0, Math.max(fence, 0))
    .some((e) => targets.some((t) => pausedAt(e)?.includes(t)));
  const after = c.events.slice(settled + 1).some((e) => {
    const paused = pausedAt(e);
    return paused !== null && !targets.some((t) => paused.includes(t));
  });
  return fence >= 0 && settled > fence && before && after;
}

/** An assertion on what was sent, after a lost reply and a later look at the same work. */
function assertsAfterLostReply(c: Case): boolean {
  const lost = c.events.findIndex((e) => e.type === "lose-reply");
  return (
    lost >= 0 &&
    c.events
      .slice(lost + 1)
      .some((e) => e.type === "expect" && e.effects !== undefined)
  );
}

const anyEvent = (c: Case, match: (e: Event) => boolean) =>
  c.events.some(match);

/** How to tell each replay condition from a case's events and assertions. */
const FEATURE_CHECKS: [string, (c: Case) => boolean][] = [
  ["clean-startup", (c) => c.kind === "startup-clean"],
  [
    "overlap-takeover",
    (c) => c.kind === "startup-overlap" && holdsOverlapPause(c),
  ],
  ["lost-reply", assertsAfterLostReply],
  ["reordered-events", reorders],
  ["narrower-grant", narrows],
  [
    "stopped-fleet",
    (c) => anyEvent(c, (e) => e.type === "fleet" && e.state === "stopped"),
  ],
  ["inventory-without-dispatchers", visibleWhileStopped],
  [
    "hub-outage",
    (c) => anyEvent(c, (e) => e.type === "hub" && e.state === "down"),
  ],
  ["pending-decision-recovery", recoversDecision],
];

/** The replay conditions one case exercises. */
export function features(c: Case): Set<string> {
  return new Set(
    FEATURE_CHECKS.filter(([, check]) => check(c)).map(([name]) => name),
  );
}
