/**
 * Zero-dependency CLI constants shared between `dispatch/command.ts` (Optique
 * parser) and runtime modules so runtime paths such as `dispatch/run.ts`
 * never pull in Optique.
 */

/** Default HTTP port for `jig dispatch dashboard`. */
export const DEFAULT_PORT = 8765;

/** Services accepted by `jig dispatch probe --service`. */
export const PROBE_COMMAND_SERVICES = ["forge", "linear"] as const;

/** Default rolling window in days for `jig dispatch capacity`. */
export const CAPACITY_DAYS = 14;

/**
 * The tag plan's states (`tag.ts`) a follow-up records a version owed under:
 * every required check passed (`ready`), one failed with no retry left
 * (`failed`), or the version is outside automatic tagging (`manual`,
 * `imported`).
 */
export const OWED_PLAN_STATES = [
  "ready",
  "failed",
  "manual",
  "imported",
] as const;
export type OwedPlanState = (typeof OWED_PLAN_STATES)[number];
