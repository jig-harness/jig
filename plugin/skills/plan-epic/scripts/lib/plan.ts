/**
 * plan.json — the judgment half of /plan-epic. Parsed strictly: an unknown
 * key, a malformed identifier, or an edge with neither end inside the epic is
 * an error, never silently ignored — a typo'd identifier would otherwise wire
 * a blocker onto the wrong issue.
 * Contract: references/plan-schema.md.
 */

import {
  criticalPath,
  type Edge,
  findCycle,
  pointsOf,
  restrict,
} from "./graph.ts";
import {
  type Child,
  type ConflictSurfaceKind,
  carriesHumanLabel,
  ISSUE_IDENTIFIER_PATTERN,
  isOpsPending,
  isRecord,
  isTerminal,
  knownIdentifierLabels,
  knownIdentifierStates,
  type Plan,
  type PlanEdge,
  type Snapshot,
  type StateRef,
  UNREVIEWED_EDGE_REASON,
} from "./model.ts";

const PLAN_KEYS = new Set([
  "epic",
  "epicPriority",
  "intent",
  "criticalPathRationale",
  "edges",
  "lanes",
  "closures",
  "priorityOverrides",
  "batches",
  "notes",
  "gates",
]);
const SURFACE_KINDS = new Set<ConflictSurfaceKind>([
  "repository-files",
  "operator-state",
  "shared-data",
  "external-system",
]);

/** A plan.json that is malformed or does not fit the epic — a usage error, not a crash. */
export class PlanError extends Error {}

function fail(msg: string): never {
  throw new PlanError(`plan.json: ${msg}`);
}
function s(v: unknown, where: string): string {
  if (typeof v !== "string" || v.trim() === "")
    fail(`${where}: expected a non-empty string`);
  // Every string field parsed through here ends up rendered inline as prose
  // (a bullet, a table cell) by renderPlan/formatChangeset. An embedded
  // newline can open a new Markdown block — a heading, a table row — that
  // was never part of the approved changeset: a closure/edge/override reason
  // containing `\n## Later` would inject a heading readStamp and
  // spliceSection mistake for the section boundary, and one containing
  // `\n| x | y |` would inject an apparent extra row into the approval
  // table. Banning it here, once, closes every call site at once rather than
  // escaping at each render call.
  if (/[\r\n]/.test(v))
    fail(`${where}: must not contain a newline (rendered inline in the plan)`);
  return v;
}
function id(v: unknown, where: string): string {
  const x = s(v, where);
  if (!ISSUE_IDENTIFIER_PATTERN.test(x))
    fail(`${where}: "${x}" is not an issue identifier`);
  return x;
}
function arr(v: unknown, where: string): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) fail(`${where}: expected a list`);
  return v;
}

function onlyKeys(
  value: Record<string, unknown>,
  keys: string[],
  where: string,
): void {
  for (const key of Object.keys(value))
    if (!keys.includes(key)) fail(`${where}: unknown key "${key}"`);
}

/** A lane name is rendered inside `**…:**`; `*` would break that markup and the re-plan recovery. */
function laneName(v: unknown, where: string): string {
  const x = s(v, where);
  if (/[*`]/.test(x))
    fail(`${where}: "${x}" must not contain * or \` (it is rendered in bold)`);
  return x;
}

const EDGE_KEYS = [
  "from",
  "to",
  "kind",
  "reason",
  "conflictSurfaceKinds",
  "conflictFiles",
  "manualOpsPredecessor",
];

function parseSurfaces(
  e: Record<string, unknown>,
  i: number,
): ConflictSurfaceKind[] | undefined {
  if (e.conflictSurfaceKinds === undefined) return undefined;
  const surfaces = arr(
    e.conflictSurfaceKinds,
    `edges[${i}].conflictSurfaceKinds`,
  );
  if (
    surfaces.length === 0 ||
    surfaces.some((v) => !SURFACE_KINDS.has(v as ConflictSurfaceKind)) ||
    new Set(surfaces).size !== surfaces.length
  )
    fail(`edges[${i}].conflictSurfaceKinds: expected distinct known surfaces`);
  return surfaces as ConflictSurfaceKind[];
}

function parseFiles(
  e: Record<string, unknown>,
  i: number,
): string[] | undefined {
  if (e.conflictFiles === undefined) return undefined;
  const files = arr(e.conflictFiles, `edges[${i}].conflictFiles`);
  if (
    files.length === 0 ||
    files.some(
      (v) => typeof v !== "string" || v.trim() === "" || /[\r\n]/.test(v),
    ) ||
    new Set(files).size !== files.length
  )
    fail(
      `edges[${i}].conflictFiles: expected distinct non-empty single-line paths`,
    );
  return files as string[];
}

/** The edge's kind, refusing conflict-only fields on a dependency. */
function edgeKind(e: Record<string, unknown>, i: number): PlanEdge["kind"] {
  if (e.kind !== "dependency" && e.kind !== "conflict")
    fail(`edges[${i}].kind: expected "dependency" or "conflict"`);
  if (
    e.kind !== "conflict" &&
    (e.conflictSurfaceKinds !== undefined ||
      e.conflictFiles !== undefined ||
      e.manualOpsPredecessor !== undefined)
  )
    fail(`edges[${i}]: conflict surfaces belong only on conflict edges`);
  return e.kind;
}

function parseEdge(e: unknown, i: number): PlanEdge {
  if (!isRecord(e)) fail(`edges[${i}]: expected an object`);
  onlyKeys(e, EDGE_KEYS, `edges[${i}]`);
  const kind = edgeKind(e, i);
  const surfaces = parseSurfaces(e, i);
  const files = parseFiles(e, i);
  if (surfaces?.includes("repository-files") && !files)
    fail(`edges[${i}]: repository-file conflicts require conflictFiles`);
  if (files && !surfaces?.includes("repository-files"))
    fail(
      `edges[${i}]: conflictFiles require repository-files in conflictSurfaceKinds`,
    );
  if (e.manualOpsPredecessor !== undefined && e.manualOpsPredecessor !== true)
    fail(`edges[${i}].manualOpsPredecessor: expected true when provided`);
  return {
    from: id(e.from, `edges[${i}].from`),
    to: id(e.to, `edges[${i}].to`),
    kind,
    reason: s(e.reason, `edges[${i}].reason`),
    ...(surfaces ? { conflictSurfaceKinds: surfaces } : {}),
    ...(files ? { conflictFiles: files } : {}),
    ...(e.manualOpsPredecessor === true
      ? { manualOpsPredecessor: true as const }
      : {}),
  };
}

function prio(v: unknown, where: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 4)
    fail(`${where}: expected 1–4 (Urgent–Low)`);
  return v;
}

function parseLane(l: unknown, i: number): Plan["lanes"][number] {
  if (!isRecord(l)) fail(`lanes[${i}]: expected an object`);
  onlyKeys(l, ["name", "issues"], `lanes[${i}]`);
  return {
    name: laneName(l.name, `lanes[${i}].name`),
    issues: arr(l.issues, `lanes[${i}].issues`).map((x, j) =>
      id(x, `lanes[${i}].issues[${j}]`),
    ),
  };
}

function closureKind(
  c: Record<string, unknown>,
  i: number,
): "done" | "canceled" | "duplicate" {
  if (c.as !== "done" && c.as !== "canceled" && c.as !== "duplicate")
    fail(`closures[${i}].as: expected done | canceled | duplicate`);
  if (c.as === "duplicate" && c.duplicateOf === undefined)
    fail(`closures[${i}]: a duplicate closure names duplicateOf`);
  if (c.as !== "duplicate" && c.duplicateOf !== undefined)
    fail(
      `closures[${i}].duplicateOf: only a duplicate closure names duplicateOf`,
    );
  return c.as;
}

function parseClosure(c: unknown, i: number): Plan["closures"][number] {
  if (!isRecord(c)) fail(`closures[${i}]: expected an object`);
  onlyKeys(c, ["issue", "as", "duplicateOf", "reason"], `closures[${i}]`);
  const as = closureKind(c, i);
  return {
    issue: id(c.issue, `closures[${i}].issue`),
    as,
    ...(c.duplicateOf === undefined
      ? {}
      : { duplicateOf: id(c.duplicateOf, `closures[${i}].duplicateOf`) }),
    reason: s(c.reason, `closures[${i}].reason`),
  };
}

function parseOverride(
  o: unknown,
  i: number,
): Plan["priorityOverrides"][number] {
  if (!isRecord(o)) fail(`priorityOverrides[${i}]: expected an object`);
  onlyKeys(o, ["issue", "priority", "reason"], `priorityOverrides[${i}]`);
  return {
    issue: id(o.issue, `priorityOverrides[${i}].issue`),
    priority: prio(o.priority, `priorityOverrides[${i}].priority`),
    reason: s(o.reason, `priorityOverrides[${i}].reason`),
  };
}

function parseBatch(b: unknown, i: number): Plan["batches"][number] {
  if (!isRecord(b)) fail(`batches[${i}]: expected an object`);
  onlyKeys(b, ["issues", "reason"], `batches[${i}]`);
  const issues = arr(b.issues, `batches[${i}].issues`).map((x, j) =>
    id(x, `batches[${i}].issues[${j}]`),
  );
  // The arity floor is on DISTINCT issues — ['ENG-2', 'ENG-2'] has length
  // 2 but names one issue, and would render a batch opportunity for a
  // single item. A repeat also has no legitimate reading (a batch is an
  // unordered set of co-workable issues), so it is refused outright
  // rather than silently deduplicated.
  const distinct = new Set(issues);
  if (distinct.size !== issues.length)
    fail(`batches[${i}]: duplicate issue in the same batch`);
  if (distinct.size < 2)
    fail(`batches[${i}]: a batch has at least two distinct issues`);
  return { issues, reason: s(b.reason, `batches[${i}].reason`) };
}

function parseGate(g: unknown, i: number): NonNullable<Plan["gates"]>[number] {
  if (!isRecord(g)) fail(`gates[${i}]: expected an object`);
  onlyKeys(g, ["issue", "gate", "reason"], `gates[${i}]`);
  if (g.gate !== "human") fail(`gates[${i}].gate: expected human`);
  return {
    issue: id(g.issue, `gates[${i}].issue`),
    gate: g.gate,
    reason: s(g.reason, `gates[${i}].reason`),
  };
}

export function parsePlan(raw: unknown): Plan {
  if (!isRecord(raw)) fail("expected an object");
  for (const k of Object.keys(raw))
    if (!PLAN_KEYS.has(k)) fail(`unknown key "${k}"`);
  const edges = arr(raw.edges, "edges").map((x, i) => parseEdge(x, i));
  const plan: Plan = {
    epic: id(raw.epic, "epic"),
    intent: s(raw.intent, "intent"),
    ...(raw.criticalPathRationale === undefined
      ? {}
      : {
          criticalPathRationale: s(
            raw.criticalPathRationale,
            "criticalPathRationale",
          ),
        }),
    edges,
    lanes: arr(raw.lanes, "lanes").map((x, i) => parseLane(x, i)),
    closures: arr(raw.closures, "closures").map((x, i) => parseClosure(x, i)),
    priorityOverrides: arr(raw.priorityOverrides, "priorityOverrides").map(
      (x, i) => parseOverride(x, i),
    ),
    batches: arr(raw.batches, "batches").map((x, i) => parseBatch(x, i)),
    notes: arr(raw.notes, "notes").map((n, i) => s(n, `notes[${i}]`)),
    ...(raw.gates === undefined
      ? {}
      : { gates: arr(raw.gates, "gates").map((x, i) => parseGate(x, i)) }),
  };
  if (raw.epicPriority !== undefined)
    plan.epicPriority = prio(raw.epicPriority, "epicPriority");
  return plan;
}

/** Children still open once the plan's closures land. */
export function projectedOpen(snap: Snapshot, plan: Plan): string[] {
  const closing = new Set(plan.closures.map((c) => c.issue));
  return snap.children
    .filter((c) => !isTerminal(c.state) && !closing.has(c.identifier))
    .map((c) => c.identifier);
}

/** What each part of `checkPlan` reads: the snapshot, the plan and what both say about every issue. */
interface Check {
  snap: Snapshot;
  plan: Plan;
  byId: Map<string, Child>;
  children: Set<string>;
  open: Set<string>;
  problems: string[];
}

/** Live `blocks` relations of the children, as `FROM>TO` keys. */
function liveBlockKeysOf(snap: Snapshot): Set<string> {
  const keys = new Set<string>();
  for (const c of snap.children) {
    for (const r of c.relations)
      if (r.type === "blocks")
        keys.add(`${c.identifier}>${r.other.identifier}`);
    for (const r of c.inverseRelations)
      if (r.type === "blocks")
        keys.add(`${r.other.identifier}>${c.identifier}`);
  }
  return keys;
}

function checkHeader({ snap, plan, problems }: Check): void {
  if (plan.epic !== snap.epic.identifier)
    problems.push(
      `plan is for ${plan.epic}, snapshot is ${snap.epic.identifier}`,
    );
  if (/^TODO\b/.test(plan.intent))
    problems.push("intent is still the TODO placeholder");
  if (plan.epicPriority === undefined && snap.epic.priority === 0)
    problems.push(
      "the epic has no priority — set plan.epicPriority (1–4), or the epic's own priority in the tracker",
    );
}

/** The manual-operations facts of one edge's predecessor. */
function checkEdgePredecessor(
  c: Check,
  e: PlanEdge,
  i: number,
  identifierLabels: Map<string, string[]>,
): void {
  const { snap, byId, problems } = c;
  const predecessor = byId.get(e.from);
  // A manual-operations predecessor outside the epic is only reachable through
  // byId when it's a child; for a true outside-epic predecessor, its
  // labels are only known if SOME relation surfaced them (identical
  // residual to identifierState above — see knownIdentifierLabels' own
  // doc comment). Unresolvable stays unresolvable: no problem is raised,
  // matching the schema's stance that verification there is the authoring
  // agent's job, not something a Snapshot the fetch layer never populated
  // can check after the fact.
  const predecessorLabels = predecessor
    ? predecessor.labels
    : identifierLabels.get(e.from);
  if (
    e.manualOpsPredecessor &&
    predecessorLabels !== undefined &&
    !predecessorLabels.includes(snap.settings.manualOpsLabel)
  )
    problems.push(
      `edges[${i}]: ${e.from} is not labelled ${snap.settings.manualOpsLabel}`,
    );
  if (
    e.kind === "conflict" &&
    predecessorLabels?.includes(snap.settings.manualOpsLabel) &&
    !e.conflictSurfaceKinds
  )
    problems.push(
      `edges[${i}]: ${snap.settings.manualOpsLabel} predecessor requires complete conflictSurfaceKinds and conflictFiles for repository-file conflicts`,
    );
}

/** An edge whose endpoint is already finished can never be wired, unless it already is. */
function checkEdgeEndpoints(
  c: Check,
  e: PlanEdge,
  i: number,
  identifierState: Map<string, StateRef>,
  liveBlockKeys: Set<string>,
): void {
  const { plan, problems } = c;
  const k = `${e.from}>${e.to}`;
  // The live-relation exception is narrow, not a blanket "already wired"
  // pass: a canceled-source blocker is always stale (plan-schema.md — "a
  // blocker whose source is canceled is removed without approval") even
  // when it's still live, and an edge whose BOTH endpoints are terminal is
  // dead weight nobody needs to retain — computeChangeset's touchesOpen
  // filter already drops it from the changeset while renderPlan prints
  // every plan.edges entry unconditionally, so accepting it here would
  // make checkPlan and renderPlan disagree about whether it exists.
  const terminal = (key: string): boolean => {
    const state = identifierState.get(key);
    return state !== undefined && isTerminal(state);
  };
  const bothTerminal = terminal(e.from) && terminal(e.to);
  const wiredLive = liveBlockKeys.has(k) && !bothTerminal;
  for (const end of [e.from, e.to]) {
    const state = identifierState.get(end);
    if (
      state &&
      isTerminal(state) &&
      !plan.closures.some((x) => x.issue === end) &&
      !(wiredLive && state.type !== "canceled")
    )
      problems.push(
        `edges[${i}]: ${end} is already ${state.name} — drop the edge, a finished issue orders nothing`,
      );
  }
}

function checkEdges(c: Check): void {
  const { snap, plan, children, problems } = c;
  // Terminal/canceled state for the edge-validity checks below must be
  // resolvable for an OUTSIDE-epic endpoint too (plan-schema.md — "at least
  // one end is a child; the other may be outside the epic"), not just for
  // snap.children — see knownIdentifierStates' own doc comment for the
  // recurring gap this closes.
  const identifierState = knownIdentifierStates(snap);
  const identifierLabels = knownIdentifierLabels(snap);
  // A terminal endpoint only makes an edge unwireable when it is not already
  // wired: a Done child can still carry a live "blocks" relation to an
  // open child, and that relation is not something this plan is proposing —
  // it already exists. Flagging it as a problem makes checkPlan reject the
  // very plan initPlan seeds from the live snapshot.
  const liveBlockKeys = liveBlockKeysOf(snap);
  const seenEdges = new Map<string, number>();
  for (const [i, e] of plan.edges.entries()) {
    checkEdgePredecessor(c, e, i, identifierLabels);
    if (!children.has(e.from) && !children.has(e.to))
      problems.push(
        `edges[${i}] ${e.from}→${e.to}: at least one end must be a child of the epic`,
      );
    if (e.from === e.to) problems.push(`edges[${i}]: self-edge on ${e.from}`);
    if (e.reason === UNREVIEWED_EDGE_REASON)
      problems.push(
        `edges[${i}]: ${e.from}→${e.to} still carries initPlan's unreviewed placeholder reason — confirm, re-kind, or drop it`,
      );
    const k = `${e.from}>${e.to}`;
    const prev = seenEdges.get(k);
    if (prev !== undefined)
      problems.push(
        `edges[${i}]: ${e.from}→${e.to} already appears in edges[${prev}]`,
      );
    seenEdges.set(k, i);
    checkEdgeEndpoints(c, e, i, identifierState, liveBlockKeys);
  }
}

/** Why an operator-step child's ops check does not let its closure through, or `null` when it does. */
function opsRefusal(snap: Snapshot, issue: string): string | null {
  const check = snap.opsChecks[issue];
  if (check?.status === "complete") return null;
  if (check === undefined) return "no check ran";
  return check.status === "unchecked"
    ? check.reason
    : "the check answered incomplete";
}

function checkClosures(c: Check): void {
  const { plan, children, problems } = c;
  const seenClosures = new Map<string, number>();
  for (const [i, cl] of plan.closures.entries()) {
    if (!children.has(cl.issue))
      problems.push(`closures[${i}]: ${cl.issue} is not a child`);
    if (cl.duplicateOf !== undefined && cl.duplicateOf === cl.issue)
      problems.push(`closures[${i}]: ${cl.issue} cannot duplicate itself`);
    const prev = seenClosures.get(cl.issue);
    if (prev !== undefined)
      problems.push(
        `closures[${i}]: ${cl.issue} already appears in closures[${prev}]`,
      );
    seenClosures.set(cl.issue, i);
    checkOpsClosure(c, cl.issue, i);
  }
}

/** The planner never closes a child waiting on an operator step on its own say: only the repository's ops check, answering complete with evidence, lets the closure through. */
function checkOpsClosure(
  { snap, byId, problems }: Check,
  issue: string,
  i: number,
): void {
  const child = byId.get(issue);
  if (!child || !isOpsPending(snap, child.state) || isTerminal(child.state))
    return;
  const refusal = opsRefusal(snap, issue);
  if (refusal !== null)
    problems.push(
      `closures[${i}]: ${issue} is waiting on an operator step and its ops check did not confirm it complete (${refusal}) — leave it open`,
    );
}

function checkCriticalPath(c: Check): void {
  const { plan, byId, open, problems } = c;
  const openEdges = restrict(open, plan.edges);
  const hasOpenCycle = findCycle([...open], openEdges) !== null;
  const critical = hasOpenCycle
    ? null
    : criticalPath([...open], openEdges, (n) =>
        pointsOf(byId.get(n)?.size ?? null),
      );
  if (
    critical &&
    critical.path.length >= 2 &&
    (!plan.criticalPathRationale || /^TODO\b/.test(plan.criticalPathRationale))
  )
    problems.push(
      "criticalPathRationale is required for a path with at least two issues",
    );
}

function checkGates(c: Check): void {
  const { snap, plan, byId, open, problems } = c;
  const seenGates = new Set<string>();
  for (const [i, gate] of (plan.gates ?? []).entries()) {
    if (!open.has(gate.issue))
      problems.push(`gates[${i}]: ${gate.issue} is not an open child`);
    if (seenGates.has(gate.issue))
      problems.push(`gates[${i}]: duplicate gate for ${gate.issue}`);
    seenGates.add(gate.issue);
    const child = byId.get(gate.issue);
    if (
      child &&
      (carriesHumanLabel(child.labels, snap.settings.hitlLabel)
        ? "human"
        : "agent") === gate.gate
    )
      problems.push(
        `gates[${i}]: ${gate.issue} already derives ${gate.gate} from its labels — remove the override`,
      );
  }
}

function checkOverrides(c: Check): void {
  const { plan, children, open, problems } = c;
  const seenOverrides = new Map<string, number>();
  for (const [i, o] of plan.priorityOverrides.entries()) {
    if (!children.has(o.issue))
      problems.push(`priorityOverrides[${i}]: ${o.issue} is not a child`);
    else if (!open.has(o.issue))
      problems.push(
        `priorityOverrides[${i}]: ${o.issue} is not an open child after closures`,
      );
    const prev = seenOverrides.get(o.issue);
    if (prev !== undefined)
      problems.push(
        `priorityOverrides[${i}]: ${o.issue} already appears in priorityOverrides[${prev}]`,
      );
    seenOverrides.set(o.issue, i);
  }
}

function checkClosingEdges({ plan, problems }: Check): void {
  const closing = new Set(plan.closures.map((x) => x.issue));
  for (const [i, e] of plan.edges.entries())
    for (const end of [e.from, e.to])
      if (closing.has(end))
        problems.push(
          `edges[${i}]: ${end} is being closed — re-point the edge or drop it`,
        );
}

function checkLanes({ plan, open, problems }: Check): void {
  const laned = new Map<string, string>();
  for (const l of plan.lanes) {
    if (/^TODO\b/.test(l.name))
      problems.push(`lane "${l.name}" is still a placeholder`);
    for (const x of l.issues) {
      if (!open.has(x))
        problems.push(
          `lane "${l.name}": ${x} is not an open child after closures`,
        );
      const prev = laned.get(x);
      if (prev !== undefined)
        problems.push(`${x} is in two lanes ("${prev}", "${l.name}")`);
      laned.set(x, l.name);
    }
  }
  for (const x of open)
    if (!laned.has(x)) problems.push(`${x} is open but in no lane`);
}

function checkBatches({ plan, open, problems }: Check): void {
  for (const [i, b] of plan.batches.entries())
    for (const x of b.issues)
      if (!open.has(x))
        problems.push(
          `batches[${i}]: ${x} is not an open child after closures`,
        );
}

function checkCycle({ plan, open, problems }: Check): void {
  // A cycle can route through an identifier OUTSIDE the epic: `edges` only
  // requires ONE end to be a child (checked above), so ENG-2→ENG-90→ENG-3→
  // ENG-2 is a valid-shaped plan whose middle hop names an issue nothing in
  // `open` contains. Restricting the cycle search to `open` alone would make
  // `restrict` drop both edges touching ENG-90 and see only ENG-3→ENG-2 — no
  // cycle. The node set for THIS check must include every identifier any
  // planned edge names, open or not; `open` still anchors which nodes matter
  // everywhere else in this function (lanes, batches) — this widening is
  // local to the cycle check alone.
  const cycleNodes = new Set(open);
  for (const e of plan.edges) {
    cycleNodes.add(e.from);
    cycleNodes.add(e.to);
  }
  const cycle = findCycle(
    [...cycleNodes],
    restrict(cycleNodes, plan.edges as Edge[]),
  );
  if (cycle)
    problems.push(`the planned edges form a cycle: ${cycle.join(" → ")}`);
}

/**
 * Cross-check the plan against the snapshot it was written for. Returns the
 * list of problems (empty = consistent) rather than throwing on the first,
 * so the planner fixes them in one pass. The snapshot carries the ops check's
 * answer for each child waiting on an operator step.
 */
export function checkPlan(snap: Snapshot, plan: Plan): string[] {
  const byId = new Map(snap.children.map((c) => [c.identifier, c]));
  const check: Check = {
    snap,
    plan,
    byId,
    children: new Set(byId.keys()),
    open: new Set(projectedOpen(snap, plan)),
    problems: [],
  };
  checkHeader(check);
  checkEdges(check);
  checkClosures(check);
  checkCriticalPath(check);
  checkGates(check);
  checkOverrides(check);
  checkClosingEdges(check);
  checkLanes(check);
  checkBatches(check);
  checkCycle(check);
  return check.problems;
}
