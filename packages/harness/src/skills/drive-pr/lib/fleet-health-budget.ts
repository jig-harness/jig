/**
 * The shared GitHub budgets a fleet-health run is gated on. Every agent on one
 * token draws on the same hourly GraphQL and REST allowances, so a run that
 * would spend most of what is left refuses before it reads anything.
 */
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import { ghRepoEnvFor } from "../../../../../../plugin/shared/gh-repo-env.ts";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import { isoFromMs } from "../../../../../../plugin/shared/time.ts";
import type { GraphqlBudget } from "./fleet-health-sources.ts";
import { ghCall as realGhCall } from "../../../../../../plugin/shared/drive/proc.ts";

/**
 * Below this many GraphQL points a sampling run is refused: the sampler spends
 * tens of points per PR against a budget every agent on this token shares.
 */
export const MIN_GRAPHQL_BUDGET = 2500;

/**
 * The REST core floor a run leaves unspent: at or below this many remaining
 * requests a run is refused (its per-pull-request reads — reviews, comments,
 * permissions, files — would spend the floor every other agent on the token
 * draws on), and a running run starts no request that would take the shared
 * remaining down to it. The floor is a per-request bound, not a per-probe one:
 * what the run itself starts between probes is charged against the last
 * probed balance, so the run's own reads cannot spend the floor while the
 * probe cadence has not yet caught up — and a charge whose request may not
 * have reached GitHub when a probe answers stays counted, because a probe
 * answer only proves what reached it, never what is still on the way.
 */
export const MIN_REST_BUDGET = 1500;

/**
 * How often a running run re-reads the shared REST budget: the probe
 * (`gh api rate_limit`) is free against the primary limits but is still a
 * subprocess, and the reserve is enforced within one cadence of spending,
 * whoever spent the requests between the probes.
 */
export const REST_SPEND_PROBE_MS = 30_000;

/** The run refused to start: its cost would not fit the shared GitHub budget. */
export class BudgetError extends Error {}

export interface RestBudget {
  remaining: number;
  /** ISO instant the core window resets. */
  resetAt: string;
}

/**
 * The REST core budget, from `gh api rate_limit` (which GitHub does not count
 * against the primary limits); `null` when the answer cannot be read.
 */
export async function restBudget(
  ghCall: typeof realGhCall = realGhCall,
  repository: string | null = null,
): Promise<RestBudget | null> {
  // Bound to the repository the run reads, so the account that serves its
  // requests is the account whose balance is probed.
  const r = await ghCall(["api", "rate_limit"], {
    stderr: "pipe",
    ...(repository === null ? {} : { env: ghRepoEnvFor(repository) }),
  });
  if (r.code !== 0 || r.timedOut || r.spawnFailed) {
    swallow(
      new Error(r.stderrTail || `exit ${r.code}`),
      "the REST rate limit could not be read",
    );
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(r.stdout);
  } catch (error) {
    swallow(error, "the REST rate limit answer is not JSON");
    return null;
  }
  const resources = isRecord(parsed) ? parsed.resources : null;
  const core = isRecord(resources) ? resources.core : null;
  if (!isRecord(core) || typeof core.remaining !== "number") return null;
  return {
    remaining: core.remaining,
    resetAt:
      typeof core.reset === "number" && Number.isFinite(core.reset)
        ? isoFromMs(core.reset * 1000)
        : "the next hourly reset",
  };
}

export interface BudgetSource {
  /** `null` = unreadable; the run proceeds and reports its own failures. */
  budget(): Promise<GraphqlBudget | null>;
  /** The shared REST core budget; absent for a run that does not gate on it. */
  restBudget?(): Promise<RestBudget | null>;
}

export interface BudgetReads {
  graphql: GraphqlBudget | null;
  /** `undefined` when the run has no REST reader. */
  rest: RestBudget | null | undefined;
}

/**
 * Both budgets, read in turn; neither once the run's deadline has passed.
 * The deadline is read live before each probe, not captured at entry: it can
 * fire while one probe is pending, and no operation starts after it.
 */
export async function readBudgets(
  deps: BudgetSource,
  deadlineFired: () => boolean,
): Promise<BudgetReads> {
  const graphql = deadlineFired() ? null : await deps.budget();
  const rest =
    deadlineFired() || deps.restBudget === undefined
      ? undefined
      : await deps.restBudget();
  return { graphql, rest };
}

export interface RestSpendReservation {
  /**
   * Record that the requests this reservation charged have ended: the read
   * that owns it returned — the transport kills and then witnesses its
   * subprocess dead by then, so a request it sent has reached GitHub and one
   * it never sent never will. The charge stays counted after this until a
   * probe that started later answers, which is the first answer that provably
   * includes it. A reservation never settled stays counted for the rest of
   * the run: over-reserving is the safe direction, and the one a lost or
   * abandoned read should fail in.
   */
  settled(): void;
}

export interface RestSpendGate {
  /**
   * Charge `requests` REST requests the run is about to start, and say why
   * they may not start (`null` when they may, and they are then charged — the
   * reservation the answer holds settles them, see
   * `RestSpendReservation`). A charge is permitted only while the balance it
   * would leave — the last probed shared remaining, less everything this run
   * has charged that a probe has not yet answered — still holds the floor
   * reserved for the other agents on the token; a refused charge spends
   * nothing.
   */
  charge(requests?: number): Promise<RestSpendReservation | string>;
}

export interface RestSpendReserve extends RestSpendGate {
  /**
   * Why no further REST read may start (`null` when they may): the charge-0
   * view of the same ledger — either the shared core remaining probed below
   * the floor reserved for the other agents on the token, or this run's own
   * charges that no probe has answered have used up the headroom above it.
   * The answer is re-read at most once per probe cadence, and an unreadable
   * budget fails open, as the start gate does.
   */
  stopReason(): Promise<string | null>;
}

/**
 * The run's runtime spending budget. The start floor alone cannot bound a
 * run: hundreds of candidate pull requests, each with paginated review,
 * comment and file listings, spend more than the floor left above the
 * minimum. Two bounds run together:
 *
 * - the probe: the shared core balance is re-read at most once every
 *   `REST_SPEND_PROBE_MS` (`gh api rate_limit`, which the primary limits do
 *   not charge), and once the remaining has fallen below `MIN_REST_BUDGET` —
 *   whoever spent the requests — no further GitHub read starts;
 * - the ledger: every request the run's own readers start is charged here
 *   before it starts, and a request whose charge would take the last probed
 *   balance below the floor does not start. A probe interval can hide a
 *   whole paginated listing and several concurrent reads, so the cadence
 *   alone cannot keep the run's own spend off the floor; the charge is what
 *   does. A charge lives in the ledger until a probe that started after its
 *   read ended answers: that is the first answer that provably includes the
 *   request (the read returned before the probe started, so the request —
 *   sent or never sent — was settled before GitHub computed the balance),
 *   while an earlier answer may predate a request still on its way, and
 *   dropping its charge then would hand the next request headroom the
 *   in-flight one is about to consume.
 *
 * Reads the run cannot see per request — the tracker port, whose transport
 * is not the sensor's to know — are floor-checked between reads through
 * `stopReason` rather than charged. The drive-ledger read is charged with
 * everything else: see `fleet-health-rearms.ts`.
 */
export function restSpendReserve(
  deps: BudgetSource,
  nowMs: () => number,
): RestSpendReserve {
  let checkedAt: number | null = null;
  let remaining: number | null = null;
  let resetAt: string | null = null;
  /**
   * This run's charges no probe has yet provably answered, each with when
   * its read ended (`null` while it is still in flight): the ledger behind
   * `spent`.
   */
  let pending: Array<{ requests: number; settledAt: number | null }> = [];
  let probing: Promise<void> | null = null;
  const spent = (): number =>
    pending.reduce((sum, charge) => sum + charge.requests, 0);
  const floorStop = (): string | null =>
    remaining !== null && remaining < MIN_REST_BUDGET && resetAt !== null
      ? `the shared REST budget fell to ${remaining} (< ${MIN_REST_BUDGET}) until ${resetAt}, the floor reserved for every other agent on the token`
      : null;
  const probe = async (): Promise<void> => {
    const startedAt = nowMs();
    checkedAt = startedAt;
    if (deps.restBudget === undefined) return;
    const budget = await deps.restBudget();
    if (budget === null) return;
    // A probe answer includes every charge whose read ended strictly before the
    // probe started (the clock has whole-millisecond resolution, so an equal
    // instant proves no order) — its request was sent, or definitively never sent, before
    // GitHub computed this balance — so those charges leave the ledger. The
    // rest stay: a charge still in flight, or settled while this probe was
    // pending, may not be in the answer, and a charge the answer may not
    // include is still owed. An unreadable answer keeps both: the stale
    // balance stays, and the charges against it stand.
    pending = pending.filter(
      (charge) => charge.settledAt === null || charge.settledAt >= startedAt,
    );
    remaining = budget.remaining;
    resetAt = budget.resetAt;
  };
  const nothing: RestSpendReservation = { settled: () => undefined };
  /**
   * The ledger's answer for `requests` more: why they may not start, or the
   * reservation that holds their charge (`nothing` when they charge
   * nothing — a zero-cost view, or a run with no REST reader to bound).
   */
  const decide = async (
    requests: number,
  ): Promise<RestSpendReservation | string> => {
    if (probing !== null) await probing;
    else if (checkedAt === null || nowMs() - checkedAt >= REST_SPEND_PROBE_MS) {
      probing = probe()
        .catch((): void => undefined)
        .finally(() => {
          probing = null;
        });
      await probing;
    }
    const below = floorStop();
    if (below !== null) return below;
    if (remaining === null) return nothing;
    const left = remaining - spent() - requests;
    if (left < MIN_REST_BUDGET) {
      return `spending ${requests} more REST request(s) would take the shared budget to ${left}, below the ${MIN_REST_BUDGET} floor reserved for every other agent on the token${resetAt === null ? "" : ` until ${resetAt}`}`;
    }
    // A zero-cost view charges nothing; it only reads the ledger.
    if (requests === 0) return nothing;
    const entry: { requests: number; settledAt: number | null } = {
      requests,
      settledAt: null,
    };
    pending.push(entry);
    return {
      settled: () => {
        if (entry.settledAt === null) entry.settledAt = nowMs();
      },
    };
  };
  return {
    charge: (requests = 1) => decide(requests),
    stopReason: async () => {
      const answer = await decide(0);
      return typeof answer === "string" ? answer : null;
    },
  };
}

/** Refuse the run when either shared budget has reached its floor. */
export function gateBudgets({ graphql, rest }: BudgetReads): void {
  if (graphql !== null && graphql.remaining < MIN_GRAPHQL_BUDGET) {
    throw new BudgetError(
      `GitHub's GraphQL budget is ${graphql.remaining} (< ${MIN_GRAPHQL_BUDGET}) until ${graphql.resetAt}; a run would starve every other agent on this token`,
    );
  }
  // At the floor itself there is nothing a run may spend — every request
  // would come out of the reserve — so the gate refuses there too, not only
  // below it: the runtime reserve permits a request only while the balance
  // it leaves still holds the floor.
  if (rest != null && rest.remaining <= MIN_REST_BUDGET) {
    throw new BudgetError(
      `GitHub's REST core budget is ${rest.remaining} (at or below the ${MIN_REST_BUDGET} floor) until ${rest.resetAt}; a run would spend the floor every other agent on this token draws on`,
    );
  }
}

/** What the run says when a budget it should have gated on could not be read. */
export function budgetCaveats({ graphql, rest }: BudgetReads): string[] {
  const out: string[] = [];
  if (graphql === null)
    out.push(
      "GitHub's GraphQL budget could not be read before the run, so it was not gated on.",
    );
  if (rest === null)
    out.push(
      "GitHub's REST core budget could not be read before the run, so it was not gated on.",
    );
  return out;
}
