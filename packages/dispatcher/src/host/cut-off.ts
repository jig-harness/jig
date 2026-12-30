// Scope: how the lease of an attempt ends that something cut off: a refusal of
// the Hub, the end of its process, or a problem before its launch.
import { diskRefusal } from "../disk-refusal.ts";
import { type Grant, refusesWork, type ReleaseReason } from "./hub.ts";
import { HubReadCancelled } from "./lease.ts";
import { freeEnd } from "./linear-claim.ts";
import type { ProgramFailed } from "./process.ts";
import type { Held, Slot } from "./slot.ts";

/** How the lease of an attempt ends that was cut off, by a refusal of the Hub or
 * by the end of its process. */
export function cutOffEnd(
  held: Held | undefined,
  { workId }: Pick<Grant, "workId">,
): ReleaseReason {
  if (held?.phase === "launched") return "host-shutdown";
  return workId.startsWith("issue:")
    ? "source-ineligible"
    : "refused-before-launch";
}

/** Whether a failure ends the attempt it met and nothing else on this host: a
 * refusal of the Hub, or a write that the disk refused before the agent ran. */
export const endsOnlyItself = (
  error: unknown,
): error is Error & { readonly code: string } =>
  refusesWork(error) || diskRefusal(error) !== undefined;

/** How such an attempt ends. */
export function refusedEnd(
  { slot, grant }: { readonly slot: Slot; readonly grant: Grant },
  { code, message }: Error & { readonly code: string },
  { reason }: AbortSignal,
  log: (event: string, details: object) => void,
): ReleaseReason {
  const { workId, attempt } = grant;
  log("attempt-refused", { workId, attempt, code, reason: message });
  return reason === "work-stopped" ? "stopped" : cutOffEnd(slot.read(), grant);
}

/** How an attempt ends that `error` kept from launching, if it spends no try. */
export function unspentEnd(error: ProgramFailed, { reason }: AbortSignal) {
  const free =
    error instanceof HubReadCancelled ? error.releaseReason : freeEnd(error);
  return free && reason === "work-stopped" ? "stopped" : free;
}
