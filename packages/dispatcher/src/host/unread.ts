// What a follow-up keeps when its evidence could not be read or its host stopped:
// neither says anything of the work, so neither ends it like a refusal does.
import type { Answer } from "./harness.ts";
import type { ReleaseReason } from "./hub.ts";
import { HubReadTimeout } from "./lease.ts";
import { isUnread, RequestLimited } from "./request-limit.ts";
import type { Offer } from "./slot.ts";

const isFollowup = ({ target }: Offer) => target.targetKind === "followup";

/** Read evidence for the launch of an offer. A follow-up waits when nobody
 * answered, or the answer is damaged. */
export const readFor =
  <Asked extends readonly unknown[], T>(
    offer: Offer,
    read: (...asked: Asked) => Promise<T>,
  ) =>
  async (...asked: Asked): Promise<T> => {
    try {
      return await read(...asked);
    } catch (error) {
      if (
        isFollowup(offer) &&
        (error instanceof HubReadTimeout || isUnread(error))
      )
        throw new RequestLimited(error.message);
      throw error;
    }
  };

/** All reads of one look. The harness waits five seconds for its answer, as on
 * release 44, so no confirmed snapshot carries evidence older than four. */
export const LOOK_MS = 4_000;

/** Looks at the evidence of a running attempt, each time until `over` ends it,
 * and remembers why the last look got no answer. */
export function lastLook<T>(
  read: (over: AbortSignal) => Promise<T>,
  /** Until the run's own deadline, after which an answer helps nobody. */
  leftMs: () => number,
  now: () => number = () => performance.now(),
) {
  let unread: RequestLimited | undefined;
  return {
    async refresh(): Promise<T> {
      unread = undefined;
      try {
        const ms = Math.max(0, Math.min(LOOK_MS, Math.ceil(leftMs())));
        const started = now();
        const over = AbortSignal.timeout(ms);
        const result = await read(over);
        if (over.aborted || now() - started > ms)
          throw new RequestLimited(
            "The last look at the evidence took too long",
          );
        return result;
      } catch (error) {
        if (error instanceof RequestLimited) unread = error;
        throw error;
      }
    },
    /** The work did not fail when its evidence outlasted the run's deadline. */
    throwIfUnread(answer: Answer): void {
      if (
        unread &&
        answer.kind === "refused" &&
        answer.code === "dependency-unavailable"
      )
        throw unread;
    },
  };
}

/** How a follow-up ends that its host's stop kept from starting. */
export const stoppedEnd = (
  offer: Offer,
  reason: ReleaseReason | undefined,
  { reason: why }: AbortSignal,
): ReleaseReason | undefined =>
  reason === "refused-before-launch" &&
  why === "host-shutdown" &&
  isFollowup(offer)
    ? "host-shutdown"
    : reason;
