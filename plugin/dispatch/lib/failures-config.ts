/** Parsing for the machine file's `failures` section (`machine-config.ts`). */
import { isMapping } from "../../shared/config-layers.ts";
import { ok } from "../../shared/outcome.ts";
import { duration } from "./duration.ts";
import {
  DEFAULT_STARTUP_THRESHOLD,
  FAILURE_DEFAULTS,
  type FailureGrouping,
  type FailureSettings,
} from "./failures.ts";
import { type Checked, count, invalid, only } from "./machine-values.ts";

const FAILURES_KEYS = [
  "backoff",
  "backoff_max",
  "notify_after",
  "rerun_died",
  "startup_threshold",
  "group",
];

function optionalDuration(
  value: unknown,
  where: string,
  fallback: number,
): Checked<number> {
  return value === undefined || value === null
    ? ok(fallback)
    : duration(value, where);
}

/** `failures.group`: `cause` when absent. */
function failureGrouping(value: unknown): Checked<FailureGrouping> {
  if (value === undefined || value === null) return ok("cause");
  return value === "cause" || value === "scope"
    ? ok(value)
    : invalid(`failures.group must be cause or scope: ${String(value)}`);
}

/** The `failures` settings, each defaulted; a longest wait shorter than the first is refused. */
export function parseFailures(value: unknown): Checked<FailureSettings> {
  if (value === undefined || value === null) return ok({ ...FAILURE_DEFAULTS });
  if (!isMapping(value)) return invalid("failures must be a mapping");
  const known = only(value, FAILURES_KEYS, "failures");
  if (!known.ok) return known;
  const backoffMs = optionalDuration(
    value.backoff,
    "failures.backoff",
    FAILURE_DEFAULTS.backoffMs,
  );
  if (!backoffMs.ok) return backoffMs;
  const backoffMaxMs = optionalDuration(
    value.backoff_max,
    "failures.backoff_max",
    FAILURE_DEFAULTS.backoffMaxMs,
  );
  if (!backoffMaxMs.ok) return backoffMaxMs;
  const notifyAfter = count(
    value.notify_after,
    "failures.notify_after",
    FAILURE_DEFAULTS.notifyAfter,
  );
  if (!notifyAfter.ok) return notifyAfter;
  const startupThreshold = count(
    value.startup_threshold,
    "failures.startup_threshold",
    DEFAULT_STARTUP_THRESHOLD,
  );
  if (!startupThreshold.ok) return startupThreshold;
  const rerunDied = value.rerun_died ?? FAILURE_DEFAULTS.rerunDied;
  // A run again never earns another, so the bound is one or none.
  if (rerunDied !== 0 && rerunDied !== 1)
    return invalid("failures.rerun_died must be 0 or 1");
  if (backoffMaxMs.value < backoffMs.value)
    return invalid("failures.backoff_max must be at least failures.backoff");
  const group = failureGrouping(value.group);
  if (!group.ok) return group;
  return ok({
    backoffMs: backoffMs.value,
    backoffMaxMs: backoffMaxMs.value,
    notifyAfter: notifyAfter.value,
    rerunDied,
    startupThreshold: startupThreshold.value,
    group: group.value,
  });
}
