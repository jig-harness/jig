/**
 * Which comments landing after a held reply are transparent to it: a review
 * bot's follow-up that carries no new finding, so the held thread still
 * resolves on the verified push and nobody answers the follow-up.
 *
 * Two kinds of follow-up land there. A bot's **confirmation** after a push
 * ("synchronized as addressed") is a review feature and carries the bot's
 * confirmation marker. A bot's **chat acknowledgement** of a reply
 * ("acknowledged, nothing further requested") is a chat feature, carries the
 * bot's generated-reply marker (its chat marker) and lands on every answered
 * thread every round. A follow-up is transparent when no unquoted line of
 * its body opens with an outcome token, and:
 *
 *  - it carries its author's confirmation marker: a marker measured on a
 *    bot's own comments (`BUILTIN_MARKERS`) applies whether or not
 *    `review.bots` lists the bot, one a `review.bots` entry declares applies
 *    to that bot; or
 *  - its author is in the effective `review.bots` list (compared by login
 *    without regard to case or a `[bot]` suffix), and it carries that bot's
 *    chat marker and none of the bot's finding shape: no line a severity
 *    format for that login reads as a severity (`../../../../../plugin/shared/drive/severity-formats.ts`).
 *    CodeRabbit's generated-chat marker additionally needs prose made only of
 *    acknowledgement clauses from a closed set (an opener alone — thanks,
 *    noted, understood, makes sense — a fix noted, no further work, a fix
 *    not yet pushed, a check deferred to the push) within 400 characters,
 *    mentions aside, beside at most quoted echoes of the author's outcome
 *    reply — an echo identified by its first line alone, its continuation
 *    lines read only for a severity line — because the marker also appears
 *    on prose that reports a new finding. Only a recognizer known
 *    to be the bot's can prove that absence: one `review.severity_formats`
 *    declares, or a built-in one.
 *    Jig's format is assumed for the configured reviewer
 *    (`review.reviewer_app`, else the `review.bots` logins), and an assumed
 *    recognizer proves nothing, so a bot without a known format has no
 *    transparent chat follow-ups, and neither has a bot the effective list
 *    leaves out.
 *
 * Authorship is by login: an association check cannot tell a bot from a
 * person (both read `NONE`), and logins are unique across users and bots.
 *
 * Anything else is a newer comment and is triaged. No override exists for an
 * agent to assert that a comment is harmless: a comment this predicate
 * cannot classify is triaged, and a guard that refuses a state the agent has
 * verified is a finding about the guard, never a reason to pass it.
 *
 * `resolve-held-thread.ts`, `finish-round.ts`'s pre-push guard and the
 * status gate's held-thread check apply this one predicate, so a change to
 * what counts as transparent cannot land in one caller and not the others.
 */
import {
  botEntries,
  type ReviewBot,
} from "../../../../../plugin/shared/consumer.ts";
import { reviewBotEntries } from "../../../../../plugin/shared/drive/overlay.ts";
import {
  hasSeverityFormat,
  normalizeLogin,
  type SeverityFormat,
  severityOf,
} from "../../../../../plugin/shared/drive/severity-formats.ts";

/** CodeRabbit's GraphQL `author.login` (no `[bot]` suffix). */
export const CODERABBIT_LOGIN = "coderabbitai";

/**
 * The marker CodeRabbit writes into a follow-up it posts only to CONFIRM a
 * reply ("confirmed…", "synchronized as addressed"), and never into one that
 * disputes it. Measured: every CodeRabbit follow-up carrying it was a
 * confirmation.
 */
export const CODERABBIT_CONFIRMATION_MARKER =
  "<!-- coderabbit-skip-review-comment-follow-up -->";

/**
 * The marker CodeRabbit writes into every comment it generates, its chat
 * replies included. Its findings carry it too, which is why a chat
 * acknowledgement is transparent only with no finding shape in its body.
 */
export const CODERABBIT_CHAT_MARKER = "<!-- coderabbit-ai-generated:v1 -->";

/** The markers each known bot uses when its `review.bots` entry names none. */
const BUILTIN_MARKERS: Readonly<
  Record<string, { confirmation_marker: string; chat_marker: string }>
> = {
  [CODERABBIT_LOGIN]: {
    confirmation_marker: CODERABBIT_CONFIRMATION_MARKER,
    chat_marker: CODERABBIT_CHAT_MARKER,
  },
};

/** One bot with the markers in force for it. */
export interface BotMarkers {
  login: string;
  confirmationMarker: string | null;
  chatMarker: string | null;
  /** CodeRabbit's generated marker also appears on findings. */
  chatNeedsAcknowledgement: boolean;
}

/**
 * The marker an entry declares, the built-in one when it declares none, or
 * `null` when it declares something that is not a marker: an empty or blank
 * string is contained in every body, and a marker is authority to leave a
 * comment untriaged, so a malformed one grants nothing.
 */
function markerOf(
  declared: unknown,
  builtin: string | undefined,
): string | null {
  if (declared === undefined || declared === null) return builtin ?? null;
  return typeof declared === "string" && declared.trim() !== ""
    ? declared
    : null;
}

/**
 * The bots in force and their markers: each `review.bots` entry, a marker it
 * leaves unset taking the built-in one for that login; then each built-in
 * bot the list leaves out, with its measured confirmation marker and no chat
 * marker.
 */
export function botMarkers(
  entries: readonly (string | ReviewBot)[] | undefined,
  allowChatMarkers = true,
): BotMarkers[] {
  const listed = botEntries(entries ?? []).map((e) => {
    const builtin = BUILTIN_MARKERS[normalizeLogin(e.login)];
    return {
      login: normalizeLogin(e.login),
      confirmationMarker: markerOf(
        e.confirmation_marker,
        builtin?.confirmation_marker,
      ),
      chatMarker: allowChatMarkers
        ? markerOf(e.chat_marker, builtin?.chat_marker)
        : null,
      chatNeedsAcknowledgement: builtin !== undefined,
    };
  });
  const unlisted = Object.entries(BUILTIN_MARKERS)
    .filter(([login]) => !listed.some((b) => b.login === login))
    .map(([login, m]) => ({
      login,
      confirmationMarker: m.confirmation_marker,
      chatMarker: null,
      chatNeedsAcknowledgement: true,
    }));
  return [...listed, ...unlisted];
}

/**
 * Minimal shape both callers' comment types can supply:
 * `resolve-held-thread.ts` reads GraphQL's nested `author{ login }`,
 * `finish-round.ts` the flattened `author` string
 * `list-unresolved-threads.ts` emits.
 */
export interface ConfirmationCandidate {
  authorLogin: string | null;
  body: string | null;
}

/**
 * `body` with every Markdown code construct replaced by a NUL: fenced blocks
 * (backtick or tilde, any length), indented code blocks and code spans of any
 * backtick-run length. Code is displayed text, never hidden markup or a
 * marker, so the replacement stays visible to every later check.
 */
function maskCode(body: string): string {
  const out: string[] = [];
  const state: BlockState = { fence: null, prevBlank: true, indented: false };
  for (const line of body.split(/\r\n|[\n\r]/u))
    out.push(maskBlockLine(line, state));
  // An HTML comment and a code span compete left to right: whichever opens
  // first owns the text, so a backtick inside a comment is not a span.
  return out
    .join("\n")
    .replace(/<!--[\s\S]*?-->|(`+)[\s\S]*?(?<!`)\1(?!`)/gu, (m) =>
      m.startsWith("<!--") ? m : "\u0000",
    );
}

interface BlockState {
  fence: { ch: string; len: number } | null;
  prevBlank: boolean;
  indented: boolean;
}

/** One line of `maskCode`'s block pass: the line, or NUL when it is code. */
function maskBlockLine(line: string, st: BlockState): string {
  if (maskFenceLine(line, st)) return "\u0000";
  const blank = line.trim() === "";
  const code =
    !blank && /^(?: {4}|\t)/u.test(line) && (st.prevBlank || st.indented);
  st.indented = code || (blank && st.indented);
  st.prevBlank = blank;
  return code ? "\u0000" : line;
}

/** Track fenced blocks; true when `line` is a fence line or inside one. */
function maskFenceLine(line: string, st: BlockState): boolean {
  if (st.fence !== null) {
    const run = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(line)?.[1] ?? "";
    if (run.startsWith(st.fence.ch) && run.length >= st.fence.len)
      st.fence = null;
    return true;
  }
  const openRun = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
  if (openRun === undefined) return false;
  st.fence = { ch: openRun.charAt(0), len: openRun.length };
  st.prevBlank = false;
  st.indented = false;
  return true;
}

/** Does any unquoted line of `body` open with an outcome token? */
function carriesOutcome(
  body: string,
  qualifyingOutcome: (body: string) => unknown,
): boolean {
  return body
    .split("\n")
    .some(
      (line) =>
        !line.trimStart().startsWith(">") && qualifyingOutcome(line) !== null,
    );
}

/** Does any line of `body` carry a severity line `login`'s formats read? */
function carriesFindingShape(
  body: string,
  login: string,
  formats?: readonly SeverityFormat[],
): boolean {
  return body
    .split("\n")
    .some((line) => severityOf(line.trim(), login, formats) !== "unknown");
}

/** Opening words of an acknowledgement, with what it thanks for. */
const ACK_OPENER =
  "(?:acknowledged?|confirm(?:ed|ing)?|noted|thanks?(?:\\s+(?:a\\s+lot|so\\s+much))?|thank\\s+you(?:\\s+(?:very|so)\\s+much)?|understood|got\\s+it|sounds\\s+good|makes\\s+sense)(?:\\s+(?:for|on)\\s+(?:the|your)\\s+(?:update|fix|reply|confirmation|clarification|explanation|follow-up))?";

/** A no-further-work statement. */
const NO_FURTHER =
  "(?:nothing\\s+further|no\\s+further\\s+(?:action|changes?|feedback|work))(?:\\s+is)?\\s+(?:requested|needed|required)(?:\\s+on\\s+(?:this|the)\\s+thread)?";

/** What a pending-push or verification clause can be about. */
const SUBJECT =
  "(?:it|this|that|they|the\\s+(?:fix|change|changes|update|commit)|your\\s+(?:fix|change|changes|update|commit))";

/** When a deferred verification happens: on the push that lands the fix. */
const ON_PUSH = `(?:(?:once|when|after)\\s+(?:${SUBJECT}\\s*)?(?:(?:is|are|'s|'re|has\\s+been|have\\s+been)\\s+)?(?:pushed|landed|lands?)|(?:on|with|in)\\s+the\\s+next\\s+(?:push|commit|review(?:\\s+(?:pass|round))?))`;

/**
 * Each clause an acknowledgement may be made of: thanks, a fix noted, no
 * further work, a fix not yet pushed, a verification deferred to the push.
 * The set is closed: a clause outside it (a request, a dispute, a remaining
 * defect, a negated acknowledgement) makes the reply a newer comment.
 */
const ACK_CLAUSES: readonly RegExp[] = [
  ACK_OPENER,
  `(?:the|your)\\s+(?:fix|change|update|reply)\\s+(?:is|has\\s+been)\\s+(?:noted|acknowledged)`,
  NO_FURTHER,
  `(?:(?:since|as)\\s+)?${SUBJECT}\\s+(?:(?:is|are|'s|'re)\\s+(?:still\\s+)?(?:not\\s+(?:yet\\s+)?pushed(?:\\s+yet)?|(?:pending|awaiting)\\s+(?:a\\s+|the\\s+)?(?:next\\s+)?push|yet\\s+to\\s+be\\s+pushed)|(?:has|have)(?:n't|\\s+not)\\s+(?:yet\\s+)?been\\s+pushed(?:\\s+yet)?)`,
  `I(?:'ll|\\s+will)\\s+(?:re-?check|re-?verify|verify|check|confirm|review|take\\s+(?:a|another)\\s+look(?:\\s+at)?)(?:\\s+${SUBJECT})?(?:\\s+again)?(?:\\s+${ON_PUSH})?`,
  ON_PUSH,
].map((p) => new RegExp(`^${p}$`, "iu"));

/**
 * The pictographs CodeRabbit decorates an acknowledgement with, and their
 * joiners. Any other pictograph stays in the prose and rejects it, since one
 * such as a cross mark can say "no" without a word.
 */
const DECORATION =
  /\u{1F407}|\u{1F389}|\u{1F44D}|\u{1F64F}|\u2705|\u{1F60A}|\u{1F642}|\u2728|\u{1F680}|[\u{1F3FB}-\u{1F3FF}]|\uFE0F|\u200D/gu;

/** A GitHub login as a mention, plain or code-formatted. */
const MENTION =
  /(^|[\s(,:;])(?:`@[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?`|@[A-Za-z0-9][A-Za-z0-9-]*(?:\[bot\])?)(?=$|[\s),.:;!?])/gmu;

/**
 * The prose of `body` an acknowledgement is read from: comments removed, code
 * masked to a NUL, mentions and decorations dropped, and each quote block
 * that echoes the author's outcome reply (its first line opens with an
 * outcome token) left out. `null` when the body holds a GitHub alert, a
 * nested quote or any other quoted text, none of which can stand beside an
 * acknowledgement. An echo is identified by its first line alone: its
 * continuation lines are accepted unread, because a genuine echo of a
 * multi-line reply carries plain prose, and only a severity line inside
 * one is still caught — by the finding-shape check over quote-stripped
 * lines in `isTransparentFollowUp`.
 */
function acknowledgementProse(
  body: string,
  qualifyingOutcome: (body: string) => unknown,
): string | null {
  const visible = maskCode(body.replace(MENTION, "$1"))
    .replace(/<!--[\s\S]*?-->/gu, "\n")
    .replace(DECORATION, "");
  // A GitHub alert (`> [!WARNING]`) is a substantive finding, never an echo.
  if (/^\s*(?:>\s*)+\[![A-Za-z]+\]/mu.test(visible)) return null;
  const prose: string[] = [];
  let echo = false;
  for (const raw of visible.split(/\r\n|[\n\r\u2028\u2029]/u)) {
    const line = raw.trim();
    if (!line.startsWith(">")) {
      echo = false;
      if (line !== "") prose.push(line);
      continue;
    }
    // A quote block is the author's reply echoed when its first line opens
    // with an outcome token; its continuation lines belong to that echo.
    if (/^>\s*>/u.test(line)) return null;
    const quoted = line.replace(/^>\s*/u, "");
    if (!echo && quoted === "") continue;
    if (!echo && qualifyingOutcome(quoted) === null) return null;
    echo = true;
  }
  return prose.join(" ");
}

/**
 * Whether a generated chat reply only acknowledges the author's reply: every
 * clause of its prose belongs to the closed set in `ACK_CLAUSES`. Its
 * generated marker alone is deliberately insufficient: CodeRabbit uses it for
 * findings as well as acknowledgements.
 */
function carriesAcknowledgement(
  body: string,
  qualifyingOutcome: (body: string) => unknown = () => null,
): boolean {
  const prose = acknowledgementProse(body, qualifyingOutcome)?.replace(
    /[\u2018\u2019]/gu,
    "'",
  );
  // A question asks something of the author; an acknowledgement does not.
  if (
    prose === undefined ||
    prose === "" ||
    prose.length > 400 ||
    prose.includes("?")
  )
    return false;
  const clauses = (prose.match(/[^.!?]+[.!?]*/gu) ?? [])
    .flatMap((sentence) =>
      sentence
        .replace(/[.!?]+$/u, "")
        .split(/\s*[,;:\u2013\u2014]\s*|\s+-\s+|\s+and\s+/iu),
    )
    .map((clause) => clause.trim().replace(/^and\s+/iu, ""))
    .filter((clause) => clause !== "");
  return (
    clauses.length > 0 &&
    clauses.every((clause) => ACK_CLAUSES.some((re) => re.test(clause)))
  );
}

/** Split into alternating text spans and whole HTML comments, empties dropped. */
function commentTokens(s: string): string[] {
  return s.split(/(<!--[\s\S]*?-->)/u).filter((t) => t !== "");
}

/**
 * Does `masked` carry `marker`? Both are read as a sequence of whole HTML
 * comments and the text between them. A comment of the marker must equal a
 * comment of the body, so a marker written inside a longer comment is that
 * comment's text; text of the marker is matched inside one text span, never
 * across a comment, so removing a comment cannot join two spans into a marker.
 */
function carriesMarker(masked: string, marker: string): boolean {
  const want = commentTokens(marker);
  const have = commentTokens(masked);
  const isComment = (t: string): boolean => t.startsWith("<!--");
  for (let i = 0; i + want.length <= have.length; i++) {
    const ok = want.every((w, k) => {
      const h = have[i + k] as string;
      if (isComment(w) || isComment(h)) return w === h;
      if (want.length === 1) return h.includes(w);
      if (k === 0) return h.endsWith(w);
      if (k === want.length - 1) return h.startsWith(w);
      return h === w;
    });
    if (ok) return true;
  }
  return false;
}

/**
 * Is this comment, landing after a held reply, transparent to it? See the
 * module header. `bots` defaults to the configuration's; `formats` to the
 * severity formats in force.
 */
export function isTransparentFollowUp(
  c: ConfirmationCandidate,
  qualifyingOutcome: (body: string) => unknown,
  bots: readonly BotMarkers[] = botMarkers(reviewBotEntries()),
  formats?: readonly SeverityFormat[],
): boolean {
  if (c.authorLogin === null) return false;
  const author = normalizeLogin(c.authorLogin);
  const bot = bots.find((b) => b.login === author);
  if (bot === undefined) return false;
  const body = c.body ?? "";
  if (carriesOutcome(body, qualifyingOutcome)) return false;
  if (
    bot.confirmationMarker !== null &&
    carriesMarker(maskCode(body), bot.confirmationMarker)
  )
    return true;
  return (
    bot.chatMarker !== null &&
    body.includes(bot.chatMarker) &&
    (!bot.chatNeedsAcknowledgement ||
      carriesAcknowledgement(body, qualifyingOutcome)) &&
    hasSeverityFormat(author, formats) &&
    // A severity line inside a quote (an echo's continuation) is read too.
    !carriesFindingShape(
      body.replace(/^[ \t]*(?:>[ \t]?)+/gmu, ""),
      author,
      formats,
    )
  );
}
