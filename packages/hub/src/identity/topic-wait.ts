// Scope: `topic.wait`, held until there is something to tell the session that
// leads a topic, as a poll of the feed is. The reply holds no words of the
// topic. A wait that finds no place is answered at once and comes back later,
// so many of them never take the place of a page.
import type { TopicWait, TopicWaited } from "@jig/protocol/topic-calls";
import { createSystemClock } from "../adapters/system-clock.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import { RequestRefusal } from "../server/refusal.ts";
import { checkAuthority } from "../viewer/recovery-authority.ts";
import type { IdentityContext } from "./context.ts";
import { viewerValue } from "./refusals.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

/** When a wait without a place asks again. A session goes on three minutes
 * after the last answer, so this delays none. */
const AGAIN_MS = 30_000;
/** A held wait reads again at most this often, however much the Hub decides. */
const READ_GAP_MS = 1_000;
const clock = createSystemClock();

/** The state as this session may read it. */
export type WaitStanding = Omit<TopicWaited, "serverTimeMs" | "againMs">;

/** Whether the session hears of this now. An answer that it does not know of
 * starts or renews its three minutes, and the last question or task that ends is news. */
const isNews = (
  { newest, open, openTasks = [] }: WaitStanding,
  { after, numbers, tasks }: TopicWait,
): boolean =>
  newest > after ||
  (open.length + openTasks.length === 0 && (!!numbers || !!tasks || !newest));

export async function heldTopicWait(
  {
    hub,
    now,
    viewers,
  }: Pick<IdentityContext, "now"> & {
    readonly hub: Pick<IdentityContext["hub"], "ready" | "onDecision">;
    readonly viewers: Pick<ViewerSessions, "verifyAccess" | "polls">;
  },
  {
    access,
    asked,
    signal,
  }: {
    readonly access: ViewerAccess;
    readonly asked: TopicWait;
    readonly signal: AbortSignal;
  },
  {
    look,
    stands,
  }: {
    /** Reads the topic for this session, or refuses. */
    readonly look: () => Promise<WaitStanding>;
    /** Refuses a session to which the topic closed since it was read. */
    readonly stands: () => void;
  },
) {
  const { polls } = viewers;
  const checkServing = () => {
    if (polls.ended.aborted) throw new RequestRefusal("recovery-paused");
  };
  const heldMs = Math.min(asked.waitMs, access.grantExpiresAtMs - now());
  /** The state as it was read last, once the Hub has proven that it still
   * decides and that the session still has access and leads the topic. */
  async function told(standing: WaitStanding, againMs = 0) {
    signal.throwIfAborted();
    checkServing();
    await checkAuthority(hub, signal);
    viewerValue(viewers.verifyAccess(access));
    stands();
    return { ...standing, againMs };
  }
  if (heldMs <= 0) return await told(await look());
  checkServing();
  const leave = polls.admitWait(access.principalId);
  if (!leave) return await told(await look(), AGAIN_MS);

  const over = AbortSignal.any([
    signal,
    polls.ended,
    AbortSignal.timeout(heldMs),
  ]);
  let woken = Promise.withResolvers<void>();
  let decided = false;
  const wake = () => woken.resolve();
  const onDecision = () => {
    decided = true;
    wake();
  };
  // Listen before the first read, so no answer falls between the two.
  const unsubscribe = hub.onDecision(onDecision);
  over.addEventListener("abort", wake, { once: true });
  try {
    for (;;) {
      woken = Promise.withResolvers<void>();
      decided = false;
      const readAt = clock.monotonicMs();
      const standing = await look();
      if (over.aborted || isNews(standing, asked)) return await told(standing);
      await woken.promise;
      // Whoever lost the access hears it at once, before the topic is read.
      viewerValue(viewers.verifyAccess(access));
      // Nothing was decided since the last read, so it still holds.
      if (!decided) return await told(standing);
      if (!over.aborted)
        await clock.sleep(readAt + READ_GAP_MS - clock.monotonicMs(), over);
    }
  } finally {
    unsubscribe();
    over.removeEventListener("abort", wake);
    leave();
  }
}
