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
 * left of the hour from every other agent on the token.
 */
export const MIN_REST_BUDGET = 1500;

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

/** Both budgets, read in turn; neither when the run's deadline already passed. */
export async function readBudgets(
  deps: BudgetSource,
  aborted: boolean,
): Promise<BudgetReads> {
  const graphql = aborted ? null : await deps.budget();
  const rest =
    aborted || deps.restBudget === undefined
      ? undefined
      : await deps.restBudget();
  return { graphql, rest };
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
