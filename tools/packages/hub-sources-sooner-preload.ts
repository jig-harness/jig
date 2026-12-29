// Scope: `hub-sources-preload.ts` for a walkthrough that tells the Hub of many
// changes, one after the other. The Hub leaves ten seconds between two reads
// that deliveries ask for, and one second here. The reads themselves, their
// order and every other wait are the Hub's own. A test of how deliveries
// collapse into one read takes the other preload.
import "./hub-sources-preload.ts";

/** What `COLLAPSE_MS` is in `packages/hub/src/intake/schedule.ts`, and here. */
const COLLAPSE_MS = 10_000;
const SOONER_MS = 1_000;

/** Only `refreshLoop`'s own `clock.sleep(early, signal)` collapse wait: timers
 * set deeper under `refreshOnce` (such as PostgreSQL recovery-log deadlines)
 * must keep their real delay. Under another name the walkthroughs would only
 * be slower. */
const isCollapse = (ms = 0) =>
  ms > 0 &&
  ms <= COLLAPSE_MS &&
  /\bat sleep\d* \([^\n]*\n\s*at (?:async )?refreshLoop\d* \(/.test(
    new Error("who waits").stack ?? "",
  );

const wait = globalThis.setTimeout;
globalThis.setTimeout = Object.assign(
  (run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    wait(
      run,
      isCollapse(ms) ? Math.max(0, (ms ?? 0) - COLLAPSE_MS + SOONER_MS) : ms,
      ...args,
    ),
  wait,
);
