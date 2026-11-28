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
 *    format for that login reads as a severity (`lib/severity-formats.ts`).
 *    CodeRabbit's generated-chat marker additionally needs prose made only of
 *    acknowledgement sentences, including a bounded no-further-work
 *    acknowledgement, because it can also appear on prose that reports a new
 *    finding. Only a recognizer known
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
import { botEntries, type ReviewBot } from "../../../../shared/consumer.ts";
import { reviewBotEntries } from "./overlay.ts";
import {
  hasSeverityFormat,
  normalizeLogin,
  type SeverityFormat,
  severityOf,
} from "./severity-formats.ts";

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
export function maskCode(body: string): string {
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
export function carriesFindingShape(
  body: string,
  login: string,
  formats?: readonly SeverityFormat[],
): boolean {
  return body
    .split("\n")
    .some((line) => severityOf(line.trim(), login, formats) !== "unknown");
}

/**
 * Whether a generated chat reply positively says this thread needs no more
 * work. Its generated marker alone is deliberately insufficient: CodeRabbit
 * uses it for findings as well as acknowledgements.
 */
export function carriesAcknowledgement(
  body: string,
  qualifyingOutcome: (body: string) => unknown = () => null,
): boolean {
  // Remove only real comment spans; visible text between or after them stays.
  // A leading code-formatted mention is dropped before code is masked; every
  // other code construct stays visible as a NUL.
  const visible = maskCode(
    body.replace(/^([ \t]*)`@[A-Za-z0-9_./-]+`[ \t]*/gmu, "$1"),
  ).replace(/<!--[\s\S]*?-->/gu, "\n");
  // A GitHub alert (`> [!WARNING]`) is a substantive finding, never an echo.
  if (/^\s*>\s*\[![A-Za-z]+\]/mu.test(visible)) return false;
  let quotedOther = false;
  const prose = visible
    .split(/\r\n|[\n\r\u2028\u2029]/u)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    // A quoted line is ignored only when it echoes the author's outcome
    // reply; any other quoted line is neither acknowledgement evidence nor
    // allowed beside it, so it is kept marked and rejects the whole body.
    .filter(
      (line) =>
        !(
          line.startsWith(">") &&
          qualifyingOutcome(line.replace(/^[>\s]+/u, "")) !== null
        ),
    )
    .filter((line) => {
      if (!line.startsWith(">")) return true;
      quotedOther = true;
      return false;
    })
    .filter((line) => line !== "");
  const acknowledgement = prose.join(" ");
  if (quotedOther || acknowledgement === "") return false;

  const noFurther =
    "(?:nothing further|no further (?:action|changes?|feedback|work))(?:\\s+is)?\\s+(?:requested|needed|required)(?:\\s+on\\s+(?:this|the)\\s+thread)?";
  const sentences = acknowledgement.match(/[^.!?]+[.!?]?/gu) ?? [];
  const acknowledgementSentence = new RegExp(
    `^(?:${noFurther}|(?:acknowledged?|confirm(?:ed|ing)?|noted|thanks?|thank you|understood)(?:\\s+(?:for|on)\\s+(?:the\\s+)?(?:update|fix|reply|confirmation))?(?:[:,]\\s*(?:the\\s+)?(?:fix|change|reply)\\s+is\\s+(?:noted|acknowledged))?(?:\\s*,\\s*and\\s+|\\s*,\\s*|\\s+and\\s+)?${noFurther}|(?:acknowledged?|confirm(?:ed|ing)?|noted|thanks?|thank you|understood)(?:\\s+(?:for|on)\\s+(?:the\\s+)?(?:update|fix|reply|confirmation))?)[.!?]?$`,
    "iu",
  );

  return (
    acknowledgement.length <= 280 &&
    new RegExp(`\\b${noFurther}\\b`, "iu").test(acknowledgement) &&
    !new RegExp(`\\b(?:not|never)\\b[^.!?]*\\b${noFurther}\\b`, "iu").test(
      acknowledgement,
    ) &&
    sentences.length > 0 &&
    sentences.every((sentence) => acknowledgementSentence.test(sentence.trim()))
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
    !carriesFindingShape(body, author, formats)
  );
}
