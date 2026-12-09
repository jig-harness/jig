/**
 * The two optional parts of plan.json that keep a plan current when the
 * epic's shape moves: `placed` (children added since the last rendered plan)
 * and `moves` (not-started children the plan moves out of the epic,
 * ADR-0031). Parsed strictly like the rest of the plan; checked against the
 * snapshot and the `plan_epic.scope` settings by {@link checkPlacedAndMoves}.
 */

import {
  type Child,
  isRecord,
  isTerminal,
  knownIdentifierStates,
  type MoveSign,
  type MoveTarget,
  type PlacedChild,
  type Plan,
  type PlanMove,
  type Snapshot,
} from "./model.ts";
import { arr, fail, id, onlyKeys, s } from "./plan-parse-helpers.ts";
import { isNotStarted } from "./scope.ts";
import type { PlanEpicScope } from "./settings.ts";
import { PENDING_HOLD_REASON, PLACED_HOLD_REASON } from "./placement.ts";

const SIGNS: readonly MoveSign[] = [
  "not-needed",
  "priority-rule",
  "outside-work",
];

export function parsePlaced(raw: unknown): PlacedChild[] | undefined {
  if (raw === undefined) return undefined;
  return arr(raw, "placed").map((p, i) => {
    if (!isRecord(p)) fail(`placed[${i}]: expected an object`);
    onlyKeys(p, ["issue", "assessed"], `placed[${i}]`);
    if (typeof p.assessed !== "boolean")
      fail(`placed[${i}].assessed: expected true or false`);
    return { issue: id(p.issue, `placed[${i}].issue`), assessed: p.assessed };
  });
}

function parseTarget(v: unknown, where: string): MoveTarget {
  if (!isRecord(v)) fail(`${where}: expected an object`);
  const keys = Object.keys(v);
  if (keys.length !== 1)
    fail(`${where}: name exactly one of epic, newEpic, backlog`);
  if ("epic" in v) return { epic: id(v.epic, `${where}.epic`) };
  if ("backlog" in v) {
    if (v.backlog !== true) fail(`${where}.backlog: expected true`);
    return { backlog: true };
  }
  if (!("newEpic" in v))
    fail(`${where}: unknown key "${keys[0]}" (epic, newEpic, backlog)`);
  const e = v.newEpic;
  if (!isRecord(e)) fail(`${where}.newEpic: expected an object`);
  onlyKeys(e, ["title", "type"], `${where}.newEpic`);
  return {
    newEpic: {
      title: s(e.title, `${where}.newEpic.title`),
      ...(e.type === undefined
        ? {}
        : { type: s(e.type, `${where}.newEpic.type`) }),
    },
  };
}

export function parseMoves(raw: unknown): PlanMove[] | undefined {
  if (raw === undefined) return undefined;
  return arr(raw, "moves").map((m, i) => {
    if (!isRecord(m)) fail(`moves[${i}]: expected an object`);
    onlyKeys(m, ["issue", "sign", "reason", "to"], `moves[${i}]`);
    if (!SIGNS.includes(m.sign as MoveSign))
      fail(`moves[${i}].sign: expected ${SIGNS.join(" | ")}`);
    return {
      issue: id(m.issue, `moves[${i}].issue`),
      sign: m.sign as MoveSign,
      reason: s(m.reason, `moves[${i}].reason`),
      to: parseTarget(m.to, `moves[${i}].to`),
    };
  });
}

/** The follow-up type a move's new epic takes: its own, else the mapping's entry for the original epic's type. */
export function followUpTypeOf(
  snap: Snapshot,
  scope: Pick<PlanEpicScope, "followUpType">,
  given: string | undefined,
): string | undefined {
  if (given !== undefined) return given;
  if (scope.followUpType === "chosen") return undefined;
  const original = snap.epic.type;
  return original === undefined || original === null
    ? undefined
    : scope.followUpType[original];
}

interface PlacedCheck {
  snap: Snapshot;
  plan: Plan;
  open: Set<string>;
  problems: string[];
}

/** What a move's child may be: open and not started. */
function checkMoveState(
  problems: string[],
  at: string,
  m: PlanMove,
  child: Child | undefined,
): void {
  if (child === undefined) return;
  if (isTerminal(child.state))
    problems.push(`${at}: ${m.issue} is already ${child.state.name}`);
  else if (!isNotStarted(child.state))
    problems.push(
      `${at}: ${m.issue} has started (${child.state.name}) — moving it would not reduce work in progress, so no move is proposed for it`,
    );
}

/** Whether the `signs` setting leaves out the sign a move names (`not-needed` is always allowed). */
function signExcluded(sign: MoveSign, signs: PlanEpicScope["signs"]): boolean {
  if (signs === "none") return sign !== "not-needed";
  if (sign === "priority-rule") return signs === "outside_work";
  return sign === "outside-work" && signs === "priority_rule";
}

/** The moves' share of the snapshot's rules: what may move, where, and for which sign. */
function checkMove(
  c: PlacedCheck,
  scope: PlanEpicScope,
  m: PlanMove,
  i: number,
  child: Child | undefined,
): void {
  const { problems } = c;
  const at = `moves[${i}]`;
  if (scope.candidates === "report")
    problems.push(
      `${at}: plan_epic.scope.candidates is report — the planner reports candidates and proposes no move`,
    );
  checkMoveState(problems, at, m, child);
  if (signExcluded(m.sign, scope.signs))
    problems.push(
      `${at}: the sign ${m.sign} is not one plan_epic.scope.signs (${scope.signs}) counts`,
    );
  checkDestination(c, scope, m, at);
  checkFollowUpType(c, scope, m, at);
}

function checkDestination(
  c: PlacedCheck,
  scope: PlanEpicScope,
  m: PlanMove,
  at: string,
): void {
  const { problems } = c;
  const to = m.to;
  if ("backlog" in to && scope.destination !== "backlog")
    problems.push(
      `${at}.to: plan_epic.scope.destination is follow_up_epic — move to an epic, not the backlog`,
    );
  if (!("backlog" in to) && scope.destination !== "follow_up_epic")
    problems.push(
      `${at}.to: plan_epic.scope.destination is backlog — a moved child goes to the backlog with no parent`,
    );
  if ("epic" in to) checkFollowUpEpic(c, m, to.epic, at);
}

/** An existing follow-up epic is never the original or one of its children, and is not started where the snapshot knows its state; whether it is an epic nobody holds is read at apply. */
function checkFollowUpEpic(
  c: PlacedCheck,
  m: PlanMove,
  epic: string,
  at: string,
): void {
  const { snap, plan, problems } = c;
  if (epic === plan.epic || epic === m.issue)
    problems.push(
      `${at}.to.epic: ${epic} is not a follow-up epic — a moved child never becomes a child of ${plan.epic}`,
    );
  if (snap.children.some((x) => x.identifier === epic))
    problems.push(
      `${at}.to.epic: ${epic} is a child of ${plan.epic}, not a follow-up epic`,
    );
  const state = knownIdentifierStates(snap).get(epic);
  if (state !== undefined && !isNotStarted(state))
    problems.push(
      `${at}.to.epic: ${epic} is ${state.name}, so it is no open follow-up epic that has not started`,
    );
}

/** A new epic's type may not contradict the mapping the settings fix. */
function checkFollowUpType(
  c: PlacedCheck,
  scope: PlanEpicScope,
  m: PlanMove,
  at: string,
): void {
  const to = m.to;
  if (!("newEpic" in to) || scope.followUpType === "chosen") return;
  const wanted = followUpTypeOf(c.snap, scope, undefined);
  if (
    to.newEpic.type !== undefined &&
    wanted !== undefined &&
    to.newEpic.type !== wanted
  )
    c.problems.push(
      `${at}.to.newEpic.type: plan_epic.scope.follow_up_type maps ${c.snap.epic.type ?? "the epic's type"} to ${wanted}, not ${to.newEpic.type}`,
    );
}

/** Where else in the plan a moved child appears: it leaves the plan, so nothing may still plan it. */
function movedChildInPlan(plan: Plan, issue: string): string[] {
  const places: Array<[string, boolean]> = [
    ["closures", plan.closures.some((x) => x.issue === issue)],
    ["edges", plan.edges.some((e) => e.from === issue || e.to === issue)],
    ["lanes", plan.lanes.some((l) => l.issues.includes(issue))],
    [
      "priorityOverrides",
      plan.priorityOverrides.some((o) => o.issue === issue),
    ],
    ["batches", plan.batches.some((b) => b.issues.includes(issue))],
    ["gates", (plan.gates ?? []).some((g) => g.issue === issue)],
    ["placed", (plan.placed ?? []).some((x) => x.issue === issue)],
  ];
  return places.filter(([, found]) => found).map(([name]) => name);
}

function checkMoves(c: PlacedCheck, scope: PlanEpicScope): void {
  const { snap, plan, problems } = c;
  const seen = new Set<string>();
  for (const [i, m] of (plan.moves ?? []).entries()) {
    if (seen.has(m.issue))
      problems.push(`moves[${i}]: ${m.issue} already appears in moves`);
    seen.add(m.issue);
    // A child that is no longer one has already left the epic.
    const child = snap.children.find((x) => x.identifier === m.issue);
    if (child === undefined) continue;
    checkMove(c, scope, m, i, child);
    const where = movedChildInPlan(plan, m.issue);
    if (where.length > 0)
      problems.push(
        `moves[${i}]: ${m.issue} also appears in ${where.join(", ")} — a moved child leaves the plan`,
      );
  }
  void snap;
}

function checkPlaced(c: PlacedCheck): void {
  const { plan, open, problems } = c;
  const seen = new Set<string>();
  for (const [i, p] of (plan.placed ?? []).entries()) {
    if (!open.has(p.issue))
      problems.push(`placed[${i}]: ${p.issue} is not an open child`);
    if (seen.has(p.issue))
      problems.push(`placed[${i}]: ${p.issue} already appears in placed`);
    seen.add(p.issue);
  }
  for (const [i, g] of (plan.gates ?? []).entries())
    if (g.reason === PLACED_HOLD_REASON || g.reason === PENDING_HOLD_REASON)
      problems.push(
        `gates[${i}]: this reason is the planner's own hold for ${g.issue}, derived from placed and the pending rows — remove the gate`,
      );
}

/** The checks of `placed` and `moves`; `open` is the open children after closures and moves. */
export function checkPlacedAndMoves(
  snap: Snapshot,
  plan: Plan,
  scope: PlanEpicScope,
  open: Set<string>,
  problems: string[],
): void {
  const c: PlacedCheck = { snap, plan, open, problems };
  checkPlaced(c);
  checkMoves(c, scope);
}
