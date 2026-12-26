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

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const QUOTE_PREFIX = /^ {0,3}>[ \t]?/;
const LIST_PREFIX = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/;
const BLANK_LINE = /\r?\n[ \t]*\r?\n/;

interface Fence {
  readonly char: string;
  readonly len: number;
  readonly quotes: number;
  readonly indent: number;
}

function closingTicks(text: string, from: number, count: number): number {
  const rest = text.slice(from);
  const stop = rest.search(BLANK_LINE);
  const scope = stop === -1 ? rest : rest.slice(0, stop);
  for (const match of scope.matchAll(/`+/g))
    if (match[0].length === count) return from + match.index + count;
  return -1;
}

function stripQuotes(
  line: string,
  limit = Number.POSITIVE_INFINITY,
): {
  readonly quotes: number;
  readonly rest: string;
} {
  let quotes = 0;
  let rest = line;
  while (quotes < limit) {
    const match = QUOTE_PREFIX.exec(rest);
    if (!match) break;
    quotes += 1;
    rest = rest.slice(match[0].length);
  }
  return { quotes, rest };
}

function stripSpaces(line: string, count: number): string | undefined {
  let seen = 0;
  while (seen < count && line[seen] === " ") seen += 1;
  return seen === count ? line.slice(count) : undefined;
}

function stripListMarkers(line: string): {
  readonly indent: number;
  readonly rest: string;
} {
  let indent = 0;
  let rest = line;
  while (true) {
    const match = LIST_PREFIX.exec(rest);
    if (!match) break;
    indent += match[0].length;
    rest = rest.slice(match[0].length);
  }
  return { indent, rest };
}

function fenceAt(
  line: string,
  listIndent: number,
): { readonly fence: Fence | undefined; readonly listIndent: number } {
  const { quotes, rest: afterQuotes } = stripQuotes(line);
  const isBlank = /^[ \t]*$/.test(afterQuotes);
  const leading = /^ */.exec(afterQuotes)?.[0].length ?? 0;
  const baseIndent = isBlank || leading >= listIndent ? listIndent : 0;
  const afterBase =
    baseIndent > 0 ? afterQuotes.slice(baseIndent) : afterQuotes;
  const marked = stripListMarkers(afterBase);
  const indent = baseIndent + marked.indent;
  const match = FENCE_OPEN.exec(marked.rest);
  if (!match) return { fence: undefined, listIndent: indent };
  const [, run = "", info = ""] = match;
  if (run[0] === "`" && info.includes("`"))
    return { fence: undefined, listIndent: indent };
  return {
    fence: { char: run[0] ?? "`", len: run.length, quotes, indent },
    listIndent: indent,
  };
}

function insideFence(line: string, fence: Fence): "stay" | "close" | "ended" {
  const { quotes, rest } = stripQuotes(line, fence.quotes);
  if (quotes < fence.quotes) return "ended";
  if (/^[ \t]*$/.test(rest)) return "stay";
  const body = stripSpaces(rest, fence.indent);
  if (body === undefined) return "ended";
  const run = FENCE_CLOSE.exec(body)?.[1] ?? "";
  return run[0] === fence.char && run.length >= fence.len ? "close" : "stay";
}

function stepLine(
  text: string,
  at: number,
  state: { fence: Fence | undefined; listIndent: number },
): { readonly slice: string; readonly next: number } | undefined {
  if (at > 0 && text[at - 1] !== "\n") return undefined;
  const nl = text.indexOf("\n", at);
  const lineEnd = nl === -1 ? text.length : nl;
  const line = text.slice(at, lineEnd).replace(/\r$/, "");
  const next = nl === -1 ? text.length : nl + 1;
  if (state.fence) {
    const move = insideFence(line, state.fence);
    if (move === "ended") {
      state.fence = undefined;
    } else {
      if (move === "close") state.fence = undefined;
      return { slice: text.slice(at, next), next };
    }
  }
  const opened = fenceAt(line, state.listIndent);
  state.listIndent = opened.listIndent;
  if (!opened.fence) return undefined;
  state.fence = opened.fence;
  return { slice: text.slice(at, next), next };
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

/** Remove closed HTML comments outside fenced code blocks and inline code
 * spans. Literal unclosed `<!--` tokens stay intact, and `cut` is preserved. */
export function visibleSentText(sent: SentText): SentText {
  const { text } = sent;
  let out = "";
  let i = 0;
  const state: { fence: Fence | undefined; listIndent: number } = {
    fence: undefined,
    listIndent: 0,
  };
  while (i < text.length) {
    const fenced = stepLine(text, i, state);
    if (fenced) {
      out += fenced.slice;
      i = fenced.next;
    } else if (text[i] === "`") {
      const span = stepCodeSpan(text, i);
      out += span.slice;
      i = span.next;
    } else if (text.startsWith("<!--", i)) {
      const close = text.indexOf("-->", i + 4);
      if (close !== -1) {
        i = close + 3;
      } else {
        out += "<!--";
        i += 4;
      }
    } else {
      out += text[i];
      i += 1;
    }
  }
  return { ...sent, text: out.trim() };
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
