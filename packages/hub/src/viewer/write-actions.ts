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

const REPLY_MARK_PREFIX = "<!-- jig:reply ";
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const BLANK_LINE = /\r?\n[ \t]*\r?\n/;

interface Fence {
  readonly char: string;
  readonly len: number;
}

function isTruncatedReplyMark(tail: string): boolean {
  if (REPLY_MARK_PREFIX.startsWith(tail)) return tail.length >= 4;
  if (!tail.startsWith(REPLY_MARK_PREFIX)) return false;
  return /^[0-9a-f]{0,32}(?: --?)?$/.test(tail.slice(REPLY_MARK_PREFIX.length));
}

function hasBlankLineBefore(text: string, at: number): boolean {
  return /\r?\n\r?\n$/.test(text.slice(Math.max(0, at - 4), at));
}

function closingTicks(text: string, from: number, count: number): number {
  const rest = text.slice(from);
  const stop = rest.search(BLANK_LINE);
  const scope = stop === -1 ? rest : rest.slice(0, stop);
  for (const match of scope.matchAll(/`+/g))
    if (match[0].length === count) return from + match.index + count;
  return -1;
}

function fenceAt(line: string): Fence | undefined {
  const match = FENCE_OPEN.exec(line);
  if (!match) return undefined;
  const [, run = "", info = ""] = match;
  return run[0] === "`" && info.includes("`")
    ? undefined
    : { char: run[0] ?? "`", len: run.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const run = FENCE_CLOSE.exec(line)?.[1] ?? "";
  return run[0] === fence.char && run.length >= fence.len;
}

function stepFenceLine(
  text: string,
  at: number,
  fence: Fence | undefined,
):
  | {
      readonly slice: string;
      readonly next: number;
      readonly fence: Fence | undefined;
    }
  | undefined {
  if (at > 0 && text[at - 1] !== "\n") return undefined;
  const nl = text.indexOf("\n", at);
  const lineEnd = nl === -1 ? text.length : nl;
  const line = text.slice(at, lineEnd).replace(/\r$/, "");
  const next = nl === -1 ? text.length : nl + 1;
  if (fence)
    return {
      slice: text.slice(at, next),
      next,
      fence: closesFence(line, fence) ? undefined : fence,
    };
  const opened = fenceAt(line);
  return opened
    ? { slice: text.slice(at, next), next, fence: opened }
    : undefined;
}

function stepCodeSpan(
  text: string,
  at: number,
): { readonly slice: string; readonly next: number } {
  let end = at;
  while (text[end] === "`") end += 1;
  const close = closingTicks(text, end, end - at);
  const next = close === -1 ? end : close;
  return { slice: text.slice(at, next), next };
}

function stepComment(
  sent: SentText,
  at: number,
): {
  readonly slice: string;
  readonly next: number;
  readonly trimmedMark: boolean;
} {
  const { text } = sent;
  const close = text.indexOf("-->", at + 4);
  if (close !== -1) return { slice: "", next: close + 3, trimmedMark: false };
  const isMark =
    sent.cut &&
    sent.title === null &&
    hasBlankLineBefore(text, at) &&
    isTruncatedReplyMark(text.slice(at));
  return isMark
    ? { slice: "", next: text.length, trimmedMark: true }
    : { slice: "<!--", next: at + 4, trimmedMark: false };
}

/** Remove closed HTML comments outside fenced code blocks and inline code
 * spans, and strip a trailing truncated Jig reply mark without falsely keeping
 * `cut: true`. Literal unclosed `<!--` tokens stay intact. */
export function visibleSentText(sent: SentText): SentText {
  const { text } = sent;
  let out = "";
  let i = 0;
  let fence: Fence | undefined;
  let trimmedMark = false;
  while (i < text.length) {
    const fenced = stepFenceLine(text, i, fence);
    if (fenced) {
      ({ fence, next: i } = fenced);
      out += fenced.slice;
    } else if (text[i] === "`") {
      const span = stepCodeSpan(text, i);
      out += span.slice;
      i = span.next;
    } else if (text.startsWith("<!--", i)) {
      const comment = stepComment(sent, i);
      out += comment.slice;
      i = comment.next;
      trimmedMark ||= comment.trimmedMark;
    } else {
      out += text[i];
      i += 1;
    }
  }
  return { ...sent, text: out.trim(), cut: trimmedMark ? false : sent.cut };
}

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
    return { text: visibleSentText(sent) };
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
