/**
 * The shared GitHub budgets a fleet-health run is gated on. Every agent on one
 * token draws on the same hourly GraphQL and REST allowances, so a run that
 * would spend most of what is left refuses before it reads anything.
 */
import { swallow } from "../../../../shared/errors.ts";
import { isRecord } from "../../../../shared/guards.ts";
import { isoFromMs } from "../../../../shared/time.ts";
import type { GraphqlBudget } from "./fleet-health-sources.ts";
import { ghCall as realGhCall } from "./proc.ts";

/**
 * Below this many GraphQL points a sampling run is refused: the sampler spends
 * tens of points per PR against a budget every agent on this token shares.
 */
export const MIN_GRAPHQL_BUDGET = 2500;

/**
 * Below this many REST core requests a run is refused: its per-pull-request
 * reads (reviews, comments, permissions, files) would spend most of what is
 * left of the hour from every other agent on the token. The same floor is the
 * reserve a running run leaves: it starts no further GitHub read once the
 * shared remaining has fallen to it.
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
): Promise<RestBudget | null> {
  const r = await ghCall(["api", "rate_limit"], { stderr: "pipe" });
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

export interface RestSpendReserve {
  /**
   * Why no further REST read may start (`null` when they may): the shared
   * core remaining has fallen to the floor reserved for the other agents on
   * the token. The answer is re-read at most once per probe cadence, and an
   * unreadable budget fails open, as the start gate does.
   */
  stopReason(): Promise<string | null>;
}

/**
 * The run's runtime spending budget. The start floor alone cannot bound a
 * run: hundreds of candidate pull requests, each with paginated review,
 * comment and file listings, spend more than the floor left above the
 * minimum, so a run re-reads the shared core budget while it reads and
 * starts no further GitHub read once the remaining has fallen to
 * `MIN_REST_BUDGET` — the floor the start gate refuses below, reserved for
 * every other agent on the token whoever spent the requests between the
 * probes.
 */
export function restSpendReserve(
  deps: BudgetSource,
  nowMs: () => number,
): RestSpendReserve {
  let checkedAt: number | null = null;
  let ok = true;
  let reason: string | null = null;
  let probing: Promise<void> | null = null;
  const probe = async (): Promise<void> => {
    checkedAt = nowMs();
    if (deps.restBudget === undefined) return;
    const budget = await deps.restBudget();
    if (budget === null) return;
    if (budget.remaining >= MIN_REST_BUDGET) {
      ok = true;
      return;
    }
    ok = false;
    reason = `the shared REST budget fell to ${budget.remaining} (< ${MIN_REST_BUDGET}) until ${budget.resetAt}, the floor reserved for every other agent on the token`;
  };
  return {
    async stopReason(): Promise<string | null> {
      if (probing !== null) await probing;
      else if (
        checkedAt === null ||
        nowMs() - checkedAt >= REST_SPEND_PROBE_MS
      ) {
        probing = probe()
          .catch((): void => undefined)
          .finally(() => {
            probing = null;
          });
        await probing;
      }
      return ok ? null : reason;
    },
  };
}

/** Refuse the run when either shared budget is below its minimum. */
export function gateBudgets({ graphql, rest }: BudgetReads): void {
  if (graphql !== null && graphql.remaining < MIN_GRAPHQL_BUDGET) {
    throw new BudgetError(
      `GitHub's GraphQL budget is ${graphql.remaining} (< ${MIN_GRAPHQL_BUDGET}) until ${graphql.resetAt}; a run would starve every other agent on this token`,
    );
  }
  if (rest != null && rest.remaining < MIN_REST_BUDGET) {
    throw new BudgetError(
      `GitHub's REST core budget is ${rest.remaining} (< ${MIN_REST_BUDGET}) until ${rest.resetAt}; a run would starve every other agent on this token`,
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
