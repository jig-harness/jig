/**
 * Reference model of the Hub's review page admission
 * (design/hub-protocol/ordering-and-recovery.md#review-page-admission).
 *
 * It decides a `launch` at `effect.reserve` and again at `effect.consume`
 * from Hub-held records only: the inventories the Hub served for the work and
 * the launches it recorded for the attempt. It also decides a `launch-exited`
 * settlement and a paged review's proposal. The model is pure: it never
 * changes the state it reads.
 */
import { createHash } from "node:crypto";
import { canonical } from "../../design/hub-storage/replay-delivery.ts";

export type Decision =
  | "admitted"
  | "stale-revision"
  | "effect-forbidden"
  | "already-consumed";
export type SettlementDecision = "recorded" | "reconciliation-proof-invalid";

/** One structured occurrence the inventory digest and page digest bind. */
export type Occurrence =
  | {
      readonly threadId: string;
      readonly threadRevision: number;
    }
  | {
      readonly sourceKind: string;
      readonly sourceId: string;
      readonly sourceRevision: number;
      readonly findingId: string;
    };

/** An inventory the Hub served through `OP-HOST-08` and retains for the work. */
export interface Inventory {
  readonly digest: string;
  /** False once any field the digest binds changes or its grant is revoked. */
  readonly current: boolean;
  /** Structured occurrence identities in the Hub's own order. */
  readonly occurrences: readonly Occurrence[];
  /** Page boundaries the Hub served, as `[offset, count]`. */
  readonly pages: readonly (readonly [number, number])[];
  readonly summaryFindings: number;
}

export interface Assignment {
  readonly inventoryDigest: string;
  readonly offset: number;
  readonly count: number;
  readonly total: number;
  readonly orderId: string;
  readonly assignmentDigest: string;
  readonly predecessorReservationId: string | null;
}

export interface LaunchTarget {
  readonly workflow: string;
  readonly workId: string;
  readonly attempt: number;
  readonly reviewAssignment?: Assignment;
}

/** The two commitments a `launch-exited` settlement records. */
export interface PageResult {
  readonly assignmentDigest: string;
  readonly resultDigest: string;
}

export type Settlement =
  | {
      readonly kind: "launch-exited";
      readonly exitCode: number;
      readonly pageResult?: PageResult;
    }
  | { readonly kind: "definite-refusal" | "confirmed-absent" };

export interface Launch {
  readonly reservationId: string;
  readonly target: LaunchTarget;
  readonly status: "reserved" | "consumed" | "abandoned" | "expired";
  /** Order of consumption within the attempt; set once consumed. */
  readonly consumedSeq?: number;
  readonly settlement?: Settlement;
}

export interface HubState {
  readonly inventories: readonly Inventory[];
  readonly launches: readonly Launch[];
}

export interface AssignmentDigestInput {
  readonly workId: string;
  readonly attempt: number;
  readonly inventoryDigest: string;
  readonly offset: number;
  readonly count: number;
  readonly total: number;
  readonly orderId: string;
  readonly targets: readonly Occurrence[];
}

/** The RFC 8785 digest the Hub recomputes over its own frozen page. */
export function pageDigest(input: AssignmentDigestInput): string {
  return `sha256:${createHash("sha256").update(canonical(input)).digest("hex")}`;
}

const consumed = (state: HubState, except?: string): Launch[] =>
  state.launches
    .filter((l) => l.status === "consumed" && l.reservationId !== except)
    .sort((a, b) => (a.consumedSeq ?? 0) - (b.consumedSeq ?? 0));

const samePage = (a: Assignment, b: Assignment | undefined): boolean =>
  b !== undefined &&
  a.inventoryDigest === b.inventoryDigest &&
  a.offset === b.offset &&
  a.count === b.count;

/** A settlement that finished its page: exit zero with both commitments. */
const finished = (launch: Launch): boolean => {
  const page = launch.target.reviewAssignment;
  const settlement = launch.settlement;
  if (settlement?.kind !== "launch-exited" || settlement.exitCode !== 0)
    return false;
  const result = settlement.pageResult;
  return (
    result !== undefined &&
    result.resultDigest.length > 0 &&
    (page === undefined || result.assignmentDigest === page.assignmentDigest)
  );
};

/** Condition 1: a launch that names no review page. */
function unassigned(
  state: HubState,
  target: LaunchTarget,
  self: string,
): Decision {
  if (consumed(state, self).length > 0) return "effect-forbidden";
  if (target.workflow !== "review.respond") return "admitted";
  const served = state.inventories.at(-1);
  if (served === undefined) return "effect-forbidden";
  if (!served.current) return "stale-revision";
  return served.summaryFindings === 0 && singlePage(served)
    ? "admitted"
    : "effect-forbidden";
}

/** Served whole, as one page. */
function singlePage(inventory: Inventory): boolean {
  const [only, ...rest] = inventory.pages;
  return (
    rest.length === 0 &&
    only?.[0] === 0 &&
    only[1] === inventory.occurrences.length
  );
}

/** Conditions 2 and 3: the page is one the Hub served, with its own digest. */
function servedPage(
  inventory: Inventory,
  target: LaunchTarget,
  a: Assignment,
): boolean {
  const boundary = inventory.pages.some(
    ([offset, count]) => offset === a.offset && count === a.count,
  );
  const own = inventory.occurrences.slice(a.offset, a.offset + a.count);
  return (
    a.total === inventory.occurrences.length &&
    boundary &&
    pageDigest({
      workId: target.workId,
      attempt: target.attempt,
      inventoryDigest: a.inventoryDigest,
      offset: a.offset,
      count: a.count,
      total: a.total,
      orderId: a.orderId,
      targets: own,
    }) === a.assignmentDigest
  );
}

/** Condition 4: the chain of pages within the attempt. */
function chained(state: HubState, a: Assignment, self: string): boolean {
  const prior = consumed(state, self);
  if (a.offset === 0)
    return a.predecessorReservationId === null && prior.length === 0;
  const last = prior.at(-1);
  const page = last?.target.reviewAssignment;
  return (
    last !== undefined &&
    page !== undefined &&
    last.reservationId === a.predecessorReservationId &&
    page.inventoryDigest === a.inventoryDigest &&
    page.offset + page.count === a.offset &&
    finished(last)
  );
}

/** Decide a launch against the Hub's records, ignoring the launch itself. */
function decide(state: HubState, target: LaunchTarget, self: string): Decision {
  const a = target.reviewAssignment;
  if (a === undefined) return unassigned(state, target, self);
  if (target.workflow !== "review.respond") return "effect-forbidden";
  const inventory = state.inventories.find(
    (i) => i.digest === a.inventoryDigest,
  );
  if (inventory === undefined) return "effect-forbidden";
  if (!inventory.current) return "stale-revision";
  const held = consumed(state, self).some((l) =>
    samePage(a, l.target.reviewAssignment),
  );
  return servedPage(inventory, target, a) && chained(state, a, self) && !held
    ? "admitted"
    : "effect-forbidden";
}

/** `effect.reserve` (`OP-EFF-01`) for a `launch`. */
export function reserve(
  state: HubState,
  reservationId: string,
  target: LaunchTarget,
): Decision {
  if (state.launches.some((l) => l.reservationId === reservationId))
    return "effect-forbidden";
  return decide(state, target, reservationId);
}

/** `effect.consume` (`OP-EFF-02`): recheck the reserved target. */
export function consume(state: HubState, reservationId: string): Decision {
  const launch = state.launches.find((l) => l.reservationId === reservationId);
  if (launch?.status === "consumed") return "already-consumed";
  if (launch?.status !== "reserved") return "effect-forbidden";
  return decide(state, launch.target, reservationId);
}

/** `effect.reconcile` (`OP-EFF-04`) with a `launch-exited` settlement. */
export function settle(
  state: HubState,
  reservationId: string,
  settlement: Settlement,
): SettlementDecision {
  const launch = state.launches.find((l) => l.reservationId === reservationId);
  // A settled launch stays settled: a later settlement cannot finish its page.
  if (launch?.status !== "consumed" || launch.settlement !== undefined)
    return "reconciliation-proof-invalid";
  if (
    settlement.kind !== "launch-exited" ||
    settlement.pageResult === undefined
  )
    return "recorded";
  const page = launch.target.reviewAssignment;
  const result = settlement.pageResult;
  const valid =
    page !== undefined &&
    settlement.exitCode === 0 &&
    result !== undefined &&
    result.resultDigest.length > 0 &&
    result.assignmentDigest === page.assignmentDigest;
  return valid ? "recorded" : "reconciliation-proof-invalid";
}

/** `work.result (proposal)` (`OP-HOST-07`) for the attempt. */
export function propose(state: HubState): Decision {
  const launches = consumed(state).filter((l) => l.target.reviewAssignment);
  const total = launches[0]?.target.reviewAssignment?.total;
  if (total === undefined) return "admitted";
  // Every consumed page counts toward the total; only finished pages cover it.
  if (!launches.every(finished)) return "effect-forbidden";
  return covers(
    launches.flatMap((l) => l.target.reviewAssignment ?? []),
    total,
  )
    ? "admitted"
    : "effect-forbidden";
}

/** Pages that run from offset zero to `total` without a gap or overlap. */
function covers(pages: readonly Assignment[], total: number): boolean {
  let next = 0;
  for (const page of [...pages].sort((a, b) => a.offset - b.offset)) {
    if (page.offset !== next || page.total !== total) return false;
    next += page.count;
  }
  return next === total;
}
