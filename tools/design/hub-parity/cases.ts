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
  type Row,
  SANDBOX_PREFIX,
} from "./compare.ts";
import {
  DIMENSIONS,
  type Dimension,
  type Enrollment,
  type Event,
  type Faults,
  type Observe,
  type Outcome,
  type Prior,
  runModel,
  TASKS,
  workOf,
} from "./model.ts";
import { RERUN_EFFECT, type RerunRefusal } from "./release-rerun.ts";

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
    "attempt",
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
  owner: ["target", "generation"],
  authorize: ["target", "item", "runId", "runAttempt"],
  run: ["target", "item", "runId", "runAttempt"],
  rerun: ["target", "item", "runId", "runAttempt", "ownerGeneration"],
  exercise: ["workflow", "duty", "outcome", "result"],
  expect: ["paused", "visible", "effects", "refused"],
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
  const found: string[] = [];
  for (const [index, event] of c.events.entries()) {
    const previous = c.events[index - 1]?.at ?? 0;
    const allowed = EVENT_KEYS[event.type];
    if (!allowed) {
      found.push(`unknown event ${event.type}`);
      continue;
    }
    found.push(...shapeEventIssues(event, allowed));
    if (event.at < previous)
      found.push(`event at ${event.at}s runs the clock backwards`);
    found.push(...eventTypeIssues(event));
    found.push(...eventIssuesOfExercise(event));
  }
  return found;
}

function shapeEventIssues(event: Event, allowed: string[]): string[] {
  const found = unknownKeys(event, ["type", "at", "via", ...allowed]).map(
    (key) => `unknown ${event.type} field ${key}`,
  );
  if (event.type === "expect" && !EXPECT_ASSERTIONS.some((k) => k in event))
    found.push(`expect at ${event.at}s asserts nothing`);
  return found;
}

/** A count field that must be an integer of at least `least`; an optional one may be absent. */
function countIssue(
  event: Event,
  field: string,
  value: number | undefined,
  least: number,
  optional = false,
): string[] {
  if (value === undefined)
    return optional ? [] : [`${event.type} at ${event.at}s has no ${field}`];
  return Number.isInteger(value) && value >= least
    ? []
    : [`${event.type} at ${event.at}s has an invalid ${field} ${value}`];
}

function eventTypeIssues(event: Event): string[] {
  if (event.type === "owner")
    return countIssue(event, "generation", event.generation, 1);
  if (event.type === "authorize" || event.type === "run")
    return [
      ...countIssue(event, "runId", event.runId, 1),
      ...countIssue(event, "runAttempt", event.runAttempt, 1),
    ];
  if (event.type === "rerun")
    return [
      ...countIssue(event, "runId", event.runId, 1),
      ...countIssue(event, "runAttempt", event.runAttempt, 1),
      ...countIssue(event, "ownerGeneration", event.ownerGeneration, 1),
    ];
  if (event.type !== "observe") return [];
  const found: string[] = [];
  if (!known(TASKS, event.task)) found.push(`unknown task ${event.task}`);
  found.push(...countIssue(event, "attempt", event.attempt, 1, true));
  return found;
}

const EXERCISE_DUTIES = ["result", "duty", "failure"] as const;
const EXERCISE_OUTCOMES = ["ok", "failed"] as const;
const EXPECT_ASSERTIONS = ["paused", "visible", "effects", "refused"] as const;

function eventIssuesOfExercise(event: Event): string[] {
  if (event.type !== "exercise") return [];
  const found: string[] = [];
  if (!event.workflow) found.push(`exercise at ${event.at}s names no workflow`);
  if (!known(EXERCISE_DUTIES, event.duty))
    found.push(`exercise at ${event.at}s has unknown duty ${event.duty}`);
  if (!known(EXERCISE_OUTCOMES, event.outcome))
    found.push(`exercise at ${event.at}s has unknown outcome ${event.outcome}`);
  if (!event.result) found.push(`exercise at ${event.at}s asserts no result`);
  if (
    known(EXERCISE_OUTCOMES, event.outcome) &&
    (event.outcome === "failed") !== (event.duty === "failure")
  )
    found.push(
      `exercise at ${event.at}s outcome ${event.outcome} does not match ${event.duty}`,
    );
  return found;
}

const WORK_STATUSES = ["started", "blocked", "waiting", "done"] as const;
const DECISION_STATES = ["answered", "pending"] as const;
const ROW_FIELDS: Record<Dimension, string[]> = {
  work: ["id", "status"],
  blockers: ["id", "reason", "work"],
  decisions: ["id", "state"],
  receipts: ["id", "outcome"],
  effects: ["id", "receiver", "work"],
};

function validRow(dimension: Dimension, row: unknown): row is Row {
  if (!isRecord(row)) return false;
  const fields = ROW_FIELDS[dimension];
  if (
    JSON.stringify(Object.keys(row).sort((a, b) => a.localeCompare(b))) !==
    JSON.stringify(fields)
  )
    return false;
  if (!fields.every((field) => typeof row[field] === "string")) return false;
  if (dimension === "work") return known(WORK_STATUSES, row.status as string);
  if (dimension === "blockers") return row.id === `${row.work}/${row.reason}`;
  if (dimension === "decisions")
    return known(DECISION_STATES, row.state as string);
  if (dimension === "effects") return row.work === workOf(row.id as string);
  return true;
}

const workIdOf = (e: Observe) => `${e.target}#${e.item}`;

function observedWorks(c: Case): Set<string> {
  const works = new Set<string>();
  for (const e of c.events) if (e.type === "observe") works.add(workIdOf(e));
  return works;
}

function outageAt(c: Case, at: number): "hub-down" | "fleet-stopped" | null {
  let hub = true;
  let fleet: "running" | "stopped" = "running";
  for (const e of c.events) {
    if (e.at > at) break;
    if (e.type === "hub") hub = e.state === "up";
    if (e.type === "fleet") fleet = e.state;
  }
  if (!hub) return "hub-down";
  return fleet === "stopped" ? "fleet-stopped" : null;
}

function readyDuringOutage(c: Case, work: string): string | null {
  for (const e of c.events) {
    if (e.type !== "observe" || e.state !== "ready") continue;
    if (workIdOf(e) !== work) continue;
    const outage = outageAt(c, e.at);
    if (outage !== null) return outage;
  }
  return null;
}

function isTaskEffect(effect: string): boolean {
  const task = effect.slice(0, effect.indexOf(":"));
  return known(TASKS, task) && task !== "duty.notice";
}

function earlierVisibility(c: Case, d: Difference): boolean {
  if (d.dimension !== "work" || d.baseline !== null) return false;
  if (!validRow("work", d.candidate) || d.candidate.id !== d.id) return false;
  return observedWorks(c).has(d.id);
}

function targetedNotDiscovery(c: Case, d: Difference): boolean {
  if (d.dimension !== "receipts" || d.candidate !== null) return false;
  if (!validRow("receipts", d.baseline) || d.baseline.id !== d.id) return false;
  if (d.baseline.outcome !== "swept") return false;
  const tick = /^dispatch-tick:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/.exec(
    d.id,
  );
  return tick !== null && (tick[1] ?? "") >= c.clock;
}

interface OutageRow {
  work: string;
  reason: string | null;
}

function outageWorkRow(d: Difference): OutageRow | null {
  if (!validRow("work", d.baseline) || !validRow("work", d.candidate))
    return null;
  if (d.baseline.id !== d.id || d.candidate.id !== d.id) return null;
  if (d.baseline.status !== "started" || d.candidate.status !== "blocked")
    return null;
  return { work: d.id, reason: null };
}

function outageBlockerRow(d: Difference): OutageRow | null {
  if (d.baseline !== null || !validRow("blockers", d.candidate)) return null;
  if (d.candidate.id !== d.id) return null;
  const reason = d.candidate.reason ?? "";
  if (reason !== "hub-down" && reason !== "fleet-stopped") return null;
  return { work: d.candidate.work ?? "", reason };
}

function outageRemovedRow(
  d: Difference,
  dimension: "receipts" | "effects",
): OutageRow | null {
  const row = d.baseline;
  if (!validRow(dimension, row) || d.candidate !== null) return null;
  if (row.id !== d.id || !isTaskEffect(d.id)) return null;
  if (dimension === "receipts" && row.outcome !== "applied") return null;
  const work = dimension === "receipts" ? workOf(d.id) : (row.work ?? "");
  return { work, reason: null };
}

function outageRow(d: Difference): OutageRow | null {
  if (d.dimension === "work") return outageWorkRow(d);
  if (d.dimension === "blockers") return outageBlockerRow(d);
  if (d.dimension === "receipts" || d.dimension === "effects")
    return outageRemovedRow(d, d.dimension);
  return null;
}

function outagePause(c: Case, d: Difference): boolean {
  const row = outageRow(d);
  if (row === null) return false;
  const outage = readyDuringOutage(c, row.work);
  return outage !== null && (row.reason === null || row.reason === outage);
}

/** Each class of difference only where its dimension, transition, work and timing hold. */
function classHolds(c: Case, d: Difference): boolean | undefined {
  if (d.class === "earlier-visibility") return earlierVisibility(c, d);
  if (d.class === "targeted-not-discovery") return targetedNotDiscovery(c, d);
  if (d.class === "outage-pause") return outagePause(c, d);
  return undefined;
}

function differenceIssues(c: Case): string[] {
  const seen = new Set<string>();
  return c.differences.flatMap((d) => {
    const key = `${d.dimension}:${d.id}`;
    const duplicate = seen.has(key);
    seen.add(key);
    const holds = classHolds(c, d);
    return [
      ...(duplicate ? [`difference ${key} is declared more than once`] : []),
      ...(holds === false
        ? [
            `difference ${d.id} is ${d.class} where that condition does not hold`,
          ]
        : []),
      ...(known(DIFFERENCE_CLASSES, d.class)
        ? []
        : [`difference ${d.id} has unknown class ${d.class}`]),
      ...(known(DIMENSIONS, d.dimension)
        ? []
        : [`difference ${d.id} has unknown dimension ${d.dimension}`]),
      ...(d.reason ? [] : [`difference ${d.id} gives no reason`]),
    ];
  });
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
    .sort((a, b) => a.localeCompare(b))) {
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
  "counted-release-rerun",
] as const;

const pausedBy = (e: Event): string[] | null =>
  e.type === "expect" && e.paused !== undefined ? e.paused : null;

function cleanStartup(c: Case): boolean {
  if (c.kind !== "startup-clean") return false;
  const first = c.events[0];
  return (
    first?.type === "expect" &&
    first.paused?.length === 0 &&
    first.visible?.length === 0 &&
    first.effects?.length === 0
  );
}

function narrows(c: Case): boolean {
  const grants = new Map<string, Set<string>>();
  for (const [actor, targets] of Object.entries(c.enrollment.grants))
    grants.set(actor, new Set(targets));
  const removed = new Set<string>();
  let narrowedAt = -1;
  for (const e of c.events) {
    if (e.type !== "grant") continue;
    const before = grants.get(e.actor) ?? new Set<string>();
    const lost = [...before].filter((t) => !e.targets.includes(t));
    if (lost.length > 0) {
      narrowedAt = e.at;
      for (const target of lost) removed.add(target);
    }
    grants.set(e.actor, new Set(e.targets));
  }
  if (removed.size === 0) return false;
  const affected = [...observedWorks(c)].filter((w) =>
    removed.has(w.split("#")[0] ?? ""),
  );
  if (affected.length === 0) return false;
  return c.events.some(
    (e) =>
      e.type === "expect" &&
      e.at >= narrowedAt &&
      e.visible !== undefined &&
      affected.every((w) => !e.visible?.includes(w)) &&
      e.effects?.every((effect) => !affected.includes(workOf(effect))),
  );
}

function reorders(c: Case): boolean {
  const seen = new Map<string, number>();
  let reordered: string | null = null;
  let reorderedAt = -1;
  for (const e of c.events) {
    if (e.type !== "observe") continue;
    const work = workIdOf(e);
    const high = seen.get(work);
    if (high !== undefined && high > e.revision && reordered === null) {
      reordered = work;
      reorderedAt = e.at;
    }
    seen.set(work, Math.max(high ?? -1, e.revision));
  }
  if (reordered === null) return false;
  return c.events.some(
    (e) =>
      e.type === "expect" &&
      e.at >= reorderedAt &&
      ((e.visible ?? []).includes(reordered) ||
        (e.effects ?? []).some((effect) => workOf(effect) === reordered)),
  );
}

function pendingBefore(c: Case, crash: number): Map<string, string> {
  const pending = new Map<string, string>();
  for (const e of c.events.slice(0, crash))
    if (
      e.type === "observe" &&
      e.question !== undefined &&
      e.answer === undefined
    )
      pending.set(workIdOf(e), e.question);
  return pending;
}

function expectMentions(events: Event[], effect: string): boolean {
  return events.some(
    (e) => e.type === "expect" && (e.effects ?? []).includes(effect),
  );
}

function expectMentionsOnce(events: Event[], effect: string): boolean {
  return events.some(
    (e) =>
      e.type === "expect" &&
      e.effects !== undefined &&
      e.effects.filter((x) => x === effect).length === 1,
  );
}

function answeredAfter(
  c: Case,
  crash: number,
  work: string,
  question: string,
): number {
  return c.events.findIndex(
    (e, i) =>
      i > crash &&
      e.type === "observe" &&
      workIdOf(e) === work &&
      e.question === question &&
      e.answer !== undefined,
  );
}

function resumedAfter(
  c: Case,
  answered: number,
  notice: string,
  work: string,
): boolean {
  if (answered < 0) return false;
  return c.events
    .slice(answered + 1)
    .some(
      (e) =>
        e.type === "expect" &&
        e.effects !== undefined &&
        e.effects.includes(notice) &&
        e.effects.some(
          (effect) => workOf(effect) === work && effect !== notice,
        ),
    );
}

function recoversDecision(c: Case): boolean {
  const crash = c.events.findIndex((e) => e.type === "crash");
  if (crash < 0) return false;
  const before = c.events.slice(0, crash);
  for (const [work, question] of pendingBefore(c, crash)) {
    const notice = `duty.notice:${work}?${question}`;
    if (!expectMentions(before, notice)) continue;
    if (!expectMentionsOnce(c.events.slice(crash), notice)) continue;
    const answered = answeredAfter(c, crash, work, question);
    if (resumedAfter(c, answered, notice, work)) return true;
  }
  return false;
}

function visibleWhileStopped(c: Case): boolean {
  let stopped = false;
  let wasStopped = false;
  const works = new Set<string>();
  for (const e of c.events) {
    if (e.type === "fleet") {
      stopped = e.state === "stopped";
      if (stopped) wasStopped = true;
    }
    if (stopped && e.type === "observe") works.add(workIdOf(e));
  }
  if (!wasStopped || works.size === 0) return false;
  return c.events.some(
    (e) =>
      e.type === "expect" &&
      e.visible !== undefined &&
      [...works].every((w) => e.visible?.includes(w)) &&
      e.effects?.every((effect) => !works.has(workOf(effect))),
  );
}

function pausesTargets(
  events: Event[],
  targets: string[],
  paused: boolean,
): boolean {
  return events.some((e) => {
    const list = pausedBy(e);
    return list !== null && targets.every((t) => list.includes(t) === paused);
  });
}

function inheritedSettled(c: Case): boolean {
  const settled = new Set(
    c.events.flatMap((e) => (e.type === "settle" ? [e.effect] : [])),
  );
  return (c.prior?.uncertain ?? []).every((u) => settled.has(u.effect));
}

/** Asserted pauses on every overlapping target before the fence, and their release after the last settle. */
function holdsOverlapPause(c: Case): boolean {
  const targets = [
    ...new Set((c.prior?.writers ?? []).flatMap((w) => w.targets)),
  ];
  if (targets.length === 0) return false;
  const fence = c.events.findIndex((e) => e.type === "fence");
  const settled = c.events.findLastIndex((e) => e.type === "settle");
  if (fence < 0 || settled <= fence) return false;
  const before = pausesTargets(c.events.slice(0, fence), targets, true);
  const after = pausesTargets(c.events.slice(settled + 1), targets, false);
  return before && after && inheritedSettled(c);
}

/** An assertion on the lost effect, after a lost reply and a later look at the same work. */
function assertsAfterLostReply(c: Case): boolean {
  const lost = c.events.findIndex((e) => e.type === "lose-reply");
  const event = c.events[lost];
  if (lost < 0 || event?.type !== "lose-reply") return false;
  const work = workOf(event.effect);
  const after = c.events.slice(lost + 1);
  const observed = after.some(
    (e) => e.type === "observe" && workIdOf(e) === work,
  );
  const asserted = after.some(
    (e) =>
      e.type === "expect" &&
      e.effects !== undefined &&
      e.effects.filter((effect) => effect === event.effect).length === 1,
  );
  return observed && asserted;
}

function stoppedFleet(c: Case): boolean {
  let stopped = false;
  let wasStopped = false;
  let stoppedAt = -1;
  const ready = new Set<string>();
  for (const e of c.events) {
    if (e.type === "fleet") {
      stopped = e.state === "stopped";
      if (stopped) {
        wasStopped = true;
        stoppedAt = e.at;
      }
    }
    if (stopped && e.type === "observe" && e.state === "ready")
      ready.add(workIdOf(e));
  }
  if (!wasStopped || ready.size === 0) return false;
  return c.events.some(
    (e) =>
      e.type === "expect" &&
      e.at >= stoppedAt &&
      e.effects !== undefined &&
      [...ready].every((work) =>
        e.effects?.every((effect) => workOf(effect) !== work),
      ),
  );
}

function hubOutage(c: Case): boolean {
  let down = false;
  let wasDown = false;
  let downAt = -1;
  const ready = new Set<string>();
  for (const e of c.events) {
    if (e.type === "hub") {
      down = e.state === "down";
      if (down) {
        wasDown = true;
        downAt = e.at;
      }
    }
    if (down && e.type === "observe" && e.state === "ready")
      ready.add(workIdOf(e));
  }
  if (!wasDown || ready.size === 0) return false;
  return c.events.some(
    (e) =>
      e.type === "expect" &&
      e.at >= downAt &&
      e.effects !== undefined &&
      [...ready].every((work) =>
        e.effects?.every((effect) => workOf(effect) !== work),
      ),
  );
}

/**
 * A counted re-run: one assertion shows a sent re-run refused when reserved
 * again for the same run and attempt, and the same release refused a re-run
 * past its authorized re-runs, one naming an attempt its run has moved past
 * and one from a stale owner generation.
 */
function countsReleaseReruns(c: Case): boolean {
  return c.events.some((e) => {
    if (e.type !== "expect" || !e.refused || !e.effects) return false;
    const refused = e.refused;
    return e.effects
      .filter((effect) => effect.startsWith(`${RERUN_EFFECT}:`))
      .some((sent) => {
        const work = workOf(sent);
        const ofWork = (reason: RerunRefusal) =>
          refused.some(
            (r) =>
              r.endsWith(`!${reason}`) &&
              workOf(r.split("!")[0] ?? "") === work,
          );
        return (
          refused.includes(`${sent}!exclusivity-held`) &&
          ofWork("budget-exhausted") &&
          ofWork("stale-attempt") &&
          ofWork("stale-generation")
        );
      });
  });
}

/** How to tell each replay condition from a case's events and assertions. */
const FEATURE_CHECKS: [string, (c: Case) => boolean][] = [
  ["clean-startup", cleanStartup],
  [
    "overlap-takeover",
    (c) => c.kind === "startup-overlap" && holdsOverlapPause(c),
  ],
  ["lost-reply", assertsAfterLostReply],
  ["reordered-events", reorders],
  ["narrower-grant", narrows],
  ["stopped-fleet", stoppedFleet],
  ["inventory-without-dispatchers", visibleWhileStopped],
  ["hub-outage", hubOutage],
  ["pending-decision-recovery", recoversDecision],
  ["counted-release-rerun", countsReleaseReruns],
];

/** The replay conditions one case exercises. */
export function features(c: Case): Set<string> {
  return new Set(
    FEATURE_CHECKS.filter(([, check]) => check(c)).map(([name]) => name),
  );
}
