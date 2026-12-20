import { RequestRefusal } from "../server/refusal.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";

/** Refuse a read once another Hub has taken over, because what this one stores
 * may no longer be what was decided. */
export async function checkAuthority(
  hub: Pick<RecoveredHubStorage, "ready">,
  signal: AbortSignal,
) {
  if (!(await hub.ready())) throw new RequestRefusal("recovery-paused");
  signal.throwIfAborted();
}
