// Scope: the two answers a person has to a write whose outcome nobody saw. Only
// who may operate its repository, and sees the machine that sent it, may look
// at it here and answer. Each look and each answer reads GitHub again. The text
// that was sent goes to nobody else.
import type { SentText } from "@jig/protocol/sent-text";
import type {
  WriteCheckRequest,
  WriteSettleRequest,
} from "@jig/protocol/write-check";
import { effectVisible } from "../adapters/viewer/inbox-items.ts";
import { operatesOn } from "../core/viewer/access.ts";
import type { ViewerAccess } from "../core/viewer/ports.ts";
import type { ForgeReader } from "../effects/forge-reading.ts";
import { unknownWrites } from "../effects/unknown-writes.ts";
import { viewerValue } from "../identity/refusals.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import { RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubReply, HubRequest } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/recovered.ts";
import { operatorAccess } from "./operator-access.ts";
import { checkAuthority } from "./recovery-authority.ts";

/** How long GitHub may take. The page waits a little longer. */
const LOOK_MS = 10_000;

export function writeActions({
  hub,
  viewers,
  repositoryOf,
  now,
  forge,
}: {
  readonly hub: RecoveredHubStorage;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly repositoryOf: (workId: string) => string | undefined;
  readonly now: () => number;
  readonly forge?: ForgeReader | undefined;
}): Readonly<Record<"write.check" | "write.settle", HubHandler>> {
  const writes = unknownWrites({ hub, forge, now });

  /** The write behind an Inbox item, if this person may answer for it. One of
   * another repository does not exist for them. */
  function reservationOf(access: ViewerAccess, inboxId: string) {
    const [, reservationId] = /^effect:([0-9a-f]{32})$/.exec(inboxId) ?? [];
    const effect = reservationId && hub.describedEffect(reservationId);
    const repo = effect && repositoryOf(effect.workId);
    return repo &&
      operatesOn(access, repo) &&
      effectVisible(access, repo, effect)
      ? reservationId
      : undefined;
  }

  /** Who asks, and the write they may answer for. */
  async function admitted(request: HubRequest, inboxId: string) {
    const access = operatorAccess(request);
    await checkAuthority(hub, request.signal);
    viewerValue(viewers.verifyAccess(access));
    const reservationId = reservationOf(access, inboxId);
    if (!reservationId) throw new RequestRefusal("not-found");
    return { access, reservationId };
  }

  /** What was sent, as GitHub shows it: without the marks hidden in it. */
  async function textOf(
    reservationId: string,
  ): Promise<{ text?: SentText | null }> {
    const sent = await hub.readSentText(reservationId);
    if (!sent) return sent === null ? { text: null } : {};
    const text = sent.text.replace(/<!--[\s\S]*?(-->|$)/g, "").trim();
    return { text: { ...sent, text } };
  }

  const replied = (
    kind: string,
    replyTo: string,
    access: ViewerAccess,
    payload: object,
  ): HubReply => ({
    status: 200,
    message: {
      kind,
      v: 1,
      id: crypto.randomUUID(),
      replyTo,
      payload: {
        ...payload,
        grantRevision: access.grantRevision,
        grantExpiresAtMs: access.grantExpiresAtMs,
        serverTimeMs: now(),
      },
    },
  });

  return {
    async "write.check"(request) {
      const { signal } = request;
      const { id, payload } = request.message as WriteCheckRequest;
      const { access, reservationId } = await admitted(
        request,
        payload.inboxId,
      );
      const checked = await writes.check(reservationId, {
        withinMs: LOOK_MS,
        signal,
      });
      const text =
        request.writeText &&
        checked?.state === "waiting" &&
        checked.sentAtMs !== null
          ? await textOf(reservationId)
          : {};
      // GitHub can be slow, and the grant may have ended meanwhile.
      viewerValue(viewers.verifyAccess(access));
      if (!checked || !reservationOf(access, payload.inboxId))
        throw new RequestRefusal("not-found");
      return replied("write.check", id, access, { ...checked, ...text });
    },
    async "write.settle"(request) {
      const { signal } = request;
      const { id, payload } = request.message as WriteSettleRequest;
      const { inboxId, evidence, answer } = payload;
      const { access, reservationId } = await admitted(request, inboxId);
      const result = await writes.answer(
        { reservationId, evidence, answer, operatorId: access.principalId },
        () =>
          !signal.aborted &&
          viewers.verifyAccess(access).ok &&
          reservationOf(access, inboxId) !== undefined,
        { withinMs: LOOK_MS, signal },
      );
      if (!result.ok) throw new RequestRefusal(result.code);
      return replied("write.settle", id, access, { answer });
    },
  };
}
