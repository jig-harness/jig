/**
 * The machine file's `local_loop`: whether the dispatcher's local loop
 * (`local-view.ts`) has a timer, and how often it runs.
 *
 * ```yaml
 * local_loop:
 *   interval: 30s     # whole seconds, minutes or hours, from 10s to 1h
 * # local_loop: false  # no local loop: the next install removes its timer
 * ```
 *
 * `true`, or no `local_loop` at all, is the loop every 30 seconds.
 */
import { join } from "node:path";
import { isMapping } from "../../shared/config-layers.ts";
import { ok } from "../../shared/outcome.ts";
import { duration } from "./duration.ts";
import { type Checked, invalid, only } from "./machine-values.ts";
import { stateRoot } from "../receipts.ts";

/** The local loop's settings. */
export interface LocalLoopSettings {
  /** Whether its timer is installed. */
  enabled: boolean;
  /** How often it runs, in milliseconds: whole seconds. */
  intervalMs: number;
}

/** How often the local loop runs when the file says nothing. */
export const LOCAL_LOOP_DEFAULT_MS = 30_000;
/** The shortest interval the loop takes: each run reads every launch record and the process table. */
const LOCAL_LOOP_MIN_MS = 10_000;
/** The longest: an hour, the longest step a crontab line keeps for an interval under a day that is not a divisor of one. */
const LOCAL_LOOP_MAX_MS = 3_600_000;

const DEFAULTS: LocalLoopSettings = {
  enabled: true,
  intervalMs: LOCAL_LOOP_DEFAULT_MS,
};

/** An interval for the loop, `where` naming the setting or option it came from: whole seconds, minutes or hours, from 10s to 1h. */
export function localInterval(value: unknown, where: string): Checked<number> {
  const ms = duration(value, where);
  if (!ms.ok)
    return invalid(
      `${where} must be whole seconds, minutes or hours, such as 30s or 1m: ${String(value)}`,
    );
  if (ms.value < LOCAL_LOOP_MIN_MS)
    return invalid(
      `${where} must be at least ${LOCAL_LOOP_MIN_MS / 1000}s: ${String(value)}`,
    );
  if (ms.value > LOCAL_LOOP_MAX_MS)
    return invalid(`${where} must be at most 1h: ${String(value)}`);
  return ok(ms.value);
}

/** `local_loop` read: a flag, or a mapping with its `interval`. */
export function localLoopSettings(value: unknown): Checked<LocalLoopSettings> {
  if (value === undefined || value === true) return ok({ ...DEFAULTS });
  if (value === null)
    return invalid(
      "local_loop must not be empty; use true, false or a mapping with an interval",
    );
  if (value === false) return ok({ ...DEFAULTS, enabled: false });
  if (!isMapping(value))
    return invalid(
      "local_loop must be true, false or a mapping with an interval",
    );
  const known = only(value, ["interval"], "local_loop");
  if (!known.ok) return known;
  if (value.interval === undefined) return ok({ ...DEFAULTS });
  if (value.interval === null)
    return invalid("local_loop.interval must not be empty");
  const interval = localInterval(value.interval, "local_loop.interval");
  if (!interval.ok) return interval;
  return ok({ enabled: true, intervalMs: interval.value });
}

/** The machine file's local loop, the defaults where it has none. */
export function localLoopOf(
  machine: { localLoop?: LocalLoopSettings } | null | undefined,
): LocalLoopSettings {
  return machine?.localLoop ?? { ...DEFAULTS };
}

/** The loop's directory under the dispatcher's state directory: its lock, and its job's launcher and logs. */
export function localRoot(root = stateRoot()): string {
  return join(root, "local");
}
