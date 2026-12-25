// Scope: a Hub whose write of a closed pull request to the work partition has
// begun and does not end, as on a disk that stalls.
import { spyOn } from "bun:test";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { CARRY_OVER_MS } from "../../packages/hub/src/viewer/closed-pulls.ts";
import { HubFixtureError } from "./hub-server-data.ts";

/** The answer to `ask` when its wait runs out during that write. The clock of
 * the wait is the write itself, so no time passes. The write goes on after. */
export async function askWhileCarryHangs<T>(
  hub: Pick<RecoveredHubStorage, "applySourceInvalidation">,
  ask: () => Promise<T>,
): Promise<T> {
  const apply = hub.applySourceInvalidation;
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const written = Promise.withResolvers<void>();
  const wait = new AbortController();
  using writes = spyOn(hub, "applySourceInvalidation");
  writes.mockImplementation(async (position) => {
    wait.abort();
    await written.promise;
    return apply(position);
  });
  using clock = spyOn(AbortSignal, "timeout");
  clock.mockImplementation((ms) =>
    ms === CARRY_OVER_MS ? wait.signal : timeout(ms),
  );
  try {
    const answer = await ask();
    if (writes.mock.calls.length === 0)
      throw new HubFixtureError("nothing was carried over");
    return answer;
  } finally {
    written.resolve();
  }
}
