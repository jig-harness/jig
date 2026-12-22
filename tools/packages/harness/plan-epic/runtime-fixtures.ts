/**
 * A `Runtime` (`scripts/lib/runtime.ts`) over an in-memory tracker, for the
 * commands' tests: no configuration file, no real tracker, a fixed clock.
 */
import type { Runtime } from "../../../../packages/harness/src/skills/plan-epic/lib/runtime.ts";
import {
  DEFAULT_MAX_PLAN_AGE_DAYS,
  DEFAULT_SCOPE,
} from "../../../../packages/harness/src/skills/plan-epic/lib/settings.ts";
import { SETTINGS } from "./fixtures.ts";
import type { MemoryTracker } from "./memory-tracker.ts";
import { parseMs } from "../../../../plugin/shared/time.ts";

export const NOW_MS = parseMs("2026-09-28T00:00:00Z");

export function fakeRuntime(
  tracker: MemoryTracker,
  over: Partial<Runtime> = {},
): Runtime {
  return {
    tracker: () => tracker,
    settings: () => ({
      opsCheckCommand: null,
      maxPlanAgeDays: DEFAULT_MAX_PLAN_AGE_DAYS,
      scope: DEFAULT_SCOPE,
    }),
    normalizeKey: (input) =>
      /^(?:[A-Z][A-Z0-9]*-\d+|#[1-9]\d*)$/.test(input.trim())
        ? input.trim()
        : null,
    readContext: () => ({ settings: SETTINGS }),
    nowMs: () => NOW_MS,
    ...over,
  };
}
