/**
 * Compacting and summarizing review-thread payloads for `list-unresolved-threads.ts`:
 *
 * 1. `stripBotBoilerplate`: removes collapsible bot walkthrough / duplicated
 *    AI-agent prompt `<details>` blocks from bot-authored comments while
 *    preserving core finding prose, severity/category tokens, committable
 *    suggestions, hidden HTML markers, and all human-authored comments verbatim.
 *    A matching heading alone does not make a block duplicated boilerplate:
 *    a comment that states nothing outside its blocks keeps them, because the
 *    block is then the only place its finding is written.
 * 2. `summarizeResolvedThread`: builds a compact resolved-thread index record
 *    (`--resolved-summary`) carrying thread identity, file anchor, resolution
 *    outcome, trust, markers, human participation, and bounded previews
 *    instead of full multi-round comment bodies.
 */

/**
 * A walkthrough label the whole heading consists of, with at most a leading
 * emoji and trailing punctuation. Anchored, because a substring match would
 * also strip a substantive heading such as "Failure walkthrough".
 */
const BOILERPLATE_LABELS = [
  "prompt\\s+for\\s+ai\\s+agents",
  "analysis\\s+chain",
  "scripts\\s+executed",
  "learnings\\s+used",
  "code\\s+graph\\s+analysis",
  "additional\\s+context\\s+used",
  "recent\\s+review\\s+details",
  "finishing\\s+touches",
  "walkthrough",
  "sequence\\s+diagram",
  "tips",
  "thank\\s+you\\s+for\\s+using",
];
const BOILERPLATE_SUMMARY = new RegExp(
  `^(?:[^\\p{L}\\p{N}]+\\s*)?(?:${BOILERPLATE_LABELS.join("|")})\\s*[.!]?$`,
  "iu",
);
/** What a block must keep when it is the only place a finding is stated. */
const FINDING_EVIDENCE =
  /\*\*(?:blocker|high|medium|low)\*\*|🏷️\s*category:|```(?!suggestion\b)/m;

const ACTIONABLE_BLOCK = /```suggestion\b|committable\s+suggestion/i;
const HTML_MARKER = /<!--[\s\S]*?-->/g;
const DETAILS_TAG = /<(\/)?details\b[^>]*>/gi;
const SUMMARY_ELEMENT = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i;
/** A fence opener or closer: a run of three or more backticks or tildes. */
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})/;
/**
 * The outcome-reply grammar `reply-to-thread.ts`'s `validateOutcomeBody`
 * accepts: the token, then ASCII spaces or tabs, then a reason carrying at
 * least one letter or digit. A narrower copy here — one that also demanded a
 * dash or colon after the token — reported no outcome at all for a reply the
 * posting script accepts, such as `**deferred** filed ENG-11`.
 */
const OUTCOME_OPENER =
  /^\*\*(accepted|rejected|wont-fix|deferred|moot)\*\*[ \t]+(.+)$/;
/** The letter or digit `validateOutcomeBody` requires in the reason. */
const REASON_CONTENT = /[A-Za-z0-9]/;

const OPENING_PREVIEW_CHARS = 160;
const REPLY_PREVIEW_CHARS = 200;

interface DetailsBlock {
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
}

/** Character ranges inside fenced code blocks, where HTML is literal. */
function fencedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let openedAt = -1;
  let marker = "";
  let minimum = 0;
  let offset = 0;
  for (const line of text.split("\n")) {
    const end = offset + line.length;
    const fence = FENCE_LINE.exec(line)?.[1];
    if (fence !== undefined) {
      if (openedAt < 0) {
        openedAt = offset;
        marker = fence[0] ?? "`";
        minimum = fence.length;
      } else if (fence[0] === marker && fence.length >= minimum) {
        ranges.push([openedAt, end]);
        openedAt = -1;
      }
    }
    offset = end + 1;
  }
  if (openedAt >= 0) ranges.push([openedAt, text.length]);
  return ranges;
}

interface DetailsBlock {
  start: number;
  end: number;
  innerStart: number;
  innerEnd: number;
}

interface DetailsTag {
  at: number;
  end: number;
  closing: boolean;
}

function inFence(ranges: ReadonlyArray<[number, number]>, at: number): boolean {
  return ranges.some(([start, end]) => at >= start && at < end);
}

/** The next `<details>` or `</details>` tag outside a fenced code block. */
function nextDetailsTag(
  text: string,
  fences: ReadonlyArray<[number, number]>,
  from: number,
): DetailsTag | null {
  DETAILS_TAG.lastIndex = from;
  for (let match = DETAILS_TAG.exec(text); match !== null; ) {
    if (!inFence(fences, match.index))
      return {
        at: match.index,
        end: match.index + match[0].length,
        closing: match[1] !== undefined,
      };
    match = DETAILS_TAG.exec(text);
  }
  return null;
}

/**
 * The balanced `<details>` sections outside code fences. A section that is not
 * closed is left to its own text rather than treated as a block, and a section
 * nested in another is part of its parent. Literal `<details>` examples in a
 * fence are not sections at all.
 */
function detailsBlocks(text: string): DetailsBlock[] {
  const fences = fencedRanges(text);
  const stack: DetailsBlock[] = [];
  const blocks: DetailsBlock[] = [];
  for (
    let tag = nextDetailsTag(text, fences, 0);
    tag !== null;
    tag = nextDetailsTag(text, fences, tag.end)
  ) {
    if (!tag.closing) {
      stack.push({
        start: tag.at,
        end: tag.end,
        innerStart: tag.end,
        innerEnd: tag.end,
      });
      continue;
    }
    const block = stack.pop();
    if (block === undefined) continue;
    block.innerEnd = tag.at;
    block.end = tag.end;
    if (stack.length === 0) blocks.push(block);
  }
  return blocks;
}

/** Whether a block is bot boilerplate: a walkthrough heading with nothing actionable. */
function marksBoilerplate(block: DetailsBlock, span: string): boolean {
  const summary = SUMMARY_ELEMENT.exec(
    span.slice(0, block.innerEnd - block.start),
  );
  const summaryBody = summary?.[1] ?? "";
  const heading = summaryBody.replace(/<[^>]+>/g, " ").trim();
  return (
    heading !== "" &&
    BOILERPLATE_SUMMARY.test(heading) &&
    !ACTIONABLE_BLOCK.test(summaryBody) &&
    !ACTIONABLE_BLOCK.test(span) &&
    !FINDING_EVIDENCE.test(span)
  );
}

/**
 * Whether anything a reader still has to see is stated outside the blocks.
 * Hidden HTML markers do not count: a comment that keeps only markers outside
 * its blocks is as empty for a triager as one that keeps nothing at all.
 */
function statesOutside(body: string, blocks: readonly DetailsBlock[]): boolean {
  let rest = "";
  let at = 0;
  for (const block of blocks) {
    rest += body.slice(at, block.start);
    at = block.end;
  }
  rest += body.slice(at);
  return rest.replace(HTML_MARKER, " ").trim() !== "";
}

/** The blocks a bot comment drops: walkthrough boilerplate, never its only content. */
function boilerplateBlocks(
  body: string,
  blocks: readonly DetailsBlock[],
): DetailsBlock[] {
  const boilerplate = blocks.filter((block) =>
    marksBoilerplate(block, body.slice(block.start, block.end)),
  );
  // A block whose heading matches is not yet duplicated boilerplate: when the
  // comment states nothing outside it, that block is the one place its finding
  // is written, so stripping it would hand a triager an empty body.
  return boilerplate.length > 0 && statesOutside(body, boilerplate)
    ? boilerplate
    : [];
}

/**
 * Strip collapsible bot walkthrough and duplicated AI-agent prompt blocks from
 * a bot-authored comment body. Human comments are returned untouched, and the
 * blank lines around a removed block are collapsed there only.
 */
interface StripState {
  out: string;
  at: number;
  dropLeadingNewlines: boolean;
}

function stripBlock(
  body: string,
  block: DetailsBlock,
  drop: boolean,
  state: StripState,
): void {
  let text = body.slice(state.at, block.start);
  if (state.dropLeadingNewlines) {
    text = text.replace(/^[ \t]*\r?\n/, "");
    state.dropLeadingNewlines = false;
  }
  state.out += text;
  const span = body.slice(block.start, block.end);
  state.at = block.end;
  if (!drop) {
    state.out += span;
    return;
  }
  state.out = state.out.replace(/[ \t]*\r?\n+$/, "");
  const markers = span.match(HTML_MARKER) ?? [];
  if (markers.length > 0) {
    state.out += `${state.out === "" ? "" : "\n\n"}${markers.join("\n")}`;
  } else state.dropLeadingNewlines = true;
}

/**
 * Strip collapsible bot walkthrough and duplicated AI-agent prompt blocks from
 * a bot-authored comment body. Human comments are returned untouched, and the
 * blank lines around a removed block are collapsed there only.
 */
export function stripBotBoilerplate(body: string, isBot: boolean): string {
  if (!isBot || body === "") return body;
  const blocks = detailsBlocks(body);
  const dropped = boilerplateBlocks(body, blocks);
  if (dropped.length === 0) return body;
  const state: StripState = { out: "", at: 0, dropLeadingNewlines: false };
  for (const block of blocks)
    stripBlock(body, block, dropped.includes(block), state);
  return (state.out + body.slice(state.at)).trim();
}

export interface SummarizableComment {
  author?: { login?: string; __typename?: string } | null;
  authorAssociation?: string;
  authorRepositoryWriter?: boolean | null;
  body?: string | null;
  url?: string | null;
}

export interface ResolvedThreadSummaryInput {
  threadId: string | null;
  redacted: boolean;
  confirmedHumanStarted: boolean;
  startedByBot: boolean;
  path: string | null;
  line: number | null;
  startLine: number | null;
  diffSide: string | null;
  startDiffSide: string | null;
  isOutdated: boolean;
  url: string | null;
  commentsTruncated: boolean;
  codeScanning?: unknown;
  comments: readonly SummarizableComment[];
  redactBody: (body: string | null | undefined) => string | null;
}

/** A text's meaningful lines, markers dropped and each line trimmed. */
function meaningfulLines(text: string): string[] {
  return text
    .replace(HTML_MARKER, " ")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) => line !== "" && !/^<[/]?(?:details|summary)\b/i.test(line),
    );
}

function firstMeaningfulLine(text: string, maxChars: number): string {
  const joined = (meaningfulLines(text)[0] ?? "").replace(/\s+/g, " ").trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * A decision reply's bounded preview: its leading meaningful lines joined
 * within `maxChars`. Not the first line alone — a deferral's filed issue key
 * sits on a later line than its outcome token (`**deferred** — depends on
 * ENG-10.` then `Filed ENG-11 for this finding.`), so a first-line-only
 * preview names the dependency's key instead of the one it was filed under.
 */
function previewLines(text: string, maxChars: number): string {
  const joined = wholeText(text);
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** A text's meaningful lines joined the way a preview joins them. */
function wholeText(text: string): string {
  return meaningfulLines(text).join(" ").replace(/\s+/g, " ").trim();
}

const MARKER_MAX_CHARS = 200;

/**
 * The hidden markers one comment carries, and whether any marker was too long
 * to keep. A marker that names a decision is only attributable to the comment
 * that carries it, so callers ask one comment rather than every comment.
 */
function extractMarkers(
  comment: SummarizableComment | undefined,
  redacted: boolean,
  redactBody: (body: string | null | undefined) => string | null,
): { markers: string[]; truncated: boolean } {
  const raw = redacted ? redactBody(comment?.body) : (comment?.body ?? "");
  const markers: string[] = [];
  let truncated = false;
  if (!raw) return { markers, truncated };
  for (const match of raw.matchAll(HTML_MARKER)) {
    const marker = match[0].trim();
    if (marker === "") continue;
    if (marker.length > MARKER_MAX_CHARS) {
      truncated = true;
      continue;
    }
    if (!markers.includes(marker)) markers.push(marker);
  }
  return { markers, truncated };
}

/**
 * The outcome a thread's replies carry. `outcome` is the latest reply's token
 * whatever its author, while `trustedOutcome` is the last token a verified
 * repository writer posted — the one the triage rubric reads. A reply whose
 * verification could not be read keeps `null` rather than claiming a negative.
 */
/**
 * The outcome token a reply opens with, read the way `reply-to-thread.ts`
 * validates a posted reply: its first line, a terminal `\r` dropped as a line
 * terminator, then the shared grammar.
 */
function outcomeToken(body: string | null | undefined): string | null {
  const firstLine = ((body ?? "").trimStart().split("\n", 1)[0] ?? "").replace(
    /\r$/,
    "",
  );
  const match = OUTCOME_OPENER.exec(firstLine);
  if (match?.[1] === undefined) return null;
  return REASON_CONTENT.test(match[2] ?? "") ? match[1] : null;
}

function latestOutcomeInfo(
  comments: readonly SummarizableComment[],
  confirmedHumanStarted: boolean,
) {
  let outcome: string | null = null;
  let outcomeAuthor: string | null = null;
  let outcomeAuthorRepositoryWriter: boolean | null = null;
  let trustedOutcome: string | null = null;
  let trustedOutcomeAuthor: string | null = null;
  let outcomeIndex: number | null = null;
  let trustedOutcomeIndex: number | null = null;
  let humanParticipated = confirmedHumanStarted;

  comments.forEach((c, index) => {
    if (c.author?.__typename === "User") humanParticipated = true;
    const token = outcomeToken(c.body);
    if (token === null) return;
    const writer = c.authorRepositoryWriter ?? null;
    outcome = token;
    outcomeAuthor = c.author?.login ?? null;
    outcomeAuthorRepositoryWriter = writer;
    outcomeIndex = index;
    if (writer === true) {
      trustedOutcome = token;
      trustedOutcomeAuthor = c.author?.login ?? null;
      trustedOutcomeIndex = index;
    }
  });
  // Every outcome-bearing reply after the last verified writer's, not only
  // the latest: an unreadable reply in between may be the thread's decision
  // even when a later, verified non-writer's reply follows it.
  const laterUnverified =
    trustedOutcomeIndex !== null &&
    comments.some(
      (c, index) =>
        index > (trustedOutcomeIndex ?? index) &&
        outcomeToken(c.body) !== null &&
        (c.authorRepositoryWriter ?? null) === null,
    );
  return {
    fields: {
      outcome,
      outcomeAuthor,
      outcomeAuthorRepositoryWriter,
      trustedOutcome,
      trustedOutcomeAuthor,
      humanParticipated,
    },
    outcomeIndex,
    trustedOutcomeIndex,
    laterUnverified,
  };
}

function commentBodyText(
  comment: SummarizableComment | undefined,
  redacted: boolean,
  stripBot: boolean,
  redactBody: (body: string | null | undefined) => string | null,
): string {
  const raw = comment?.body ?? "";
  const cleaned = stripBot
    ? stripBotBoilerplate(raw, comment?.author?.__typename === "Bot")
    : raw;
  return redacted ? (redactBody(cleaned) ?? "") : cleaned;
}

interface ReasonFacts {
  trustedOutcome: string | null;
  outcome: string | null;
  laterUnverified: boolean;
  markersTruncated: boolean;
  selectedIndex: number | null;
  /** Each preview with the index of the comment it shows. */
  shown: ReadonlyArray<readonly [number | null, string | null]>;
}

/**
 * Why a summary record cannot stand for its thread. The record is a preview,
 * so it is conclusive only when the replies it shows are the whole decision:
 * every comment page was read, the decision reply and every person's words
 * appear in full, and no later reply that may supersede the decision went
 * unverified. Any reason here sends the reader to the full thread.
 */
function fullReadReasons(
  input: ResolvedThreadSummaryInput,
  facts: ReasonFacts,
): string[] {
  const reasons: string[] = [];
  if (input.commentsTruncated) reasons.push("comments-truncated");
  if (facts.markersTruncated) reasons.push("markers-truncated");
  if (facts.outcome !== null && facts.trustedOutcome === null) {
    reasons.push("outcome-unverified-author");
  }
  if (facts.laterUnverified) reasons.push("later-unverified-outcome");
  const whole = (index: number): string =>
    wholeText(
      commentBodyText(
        input.comments[index],
        input.redacted,
        index === 0,
        input.redactBody,
      ),
    );
  const shownWhole = (index: number): boolean =>
    facts.shown.some(
      ([at, preview]) => at === index && preview === whole(index),
    );
  if (facts.selectedIndex !== null && !shownWhole(facts.selectedIndex)) {
    reasons.push("outcome-preview-cut");
  }
  const personUnshown = input.comments.some(
    (c, index) =>
      (c.author?.__typename === "User" ||
        (index === 0 && input.confirmedHumanStarted)) &&
      !shownWhole(index),
  );
  if (personUnshown) reasons.push("person-reply-not-shown");
  return reasons;
}

/**
 * Compact resolved-thread summary record for `--resolved-summary`.
 * Never leaks reply-capable handles when `redacted` is true.
 */
export function summarizeResolvedThread(
  input: ResolvedThreadSummaryInput,
): Record<string, unknown> {
  const { fields, outcomeIndex, trustedOutcomeIndex, laterUnverified } =
    latestOutcomeInfo(input.comments, input.confirmedHumanStarted);
  const openingBody = commentBodyText(
    input.comments[0],
    input.redacted,
    true,
    input.redactBody,
  );
  const lastReply =
    input.comments.length > 1
      ? input.comments[input.comments.length - 1]
      : undefined;
  const lastReplySummary =
    lastReply === undefined
      ? null
      : firstMeaningfulLine(
          commentBodyText(lastReply, input.redacted, false, input.redactBody),
          REPLY_PREVIEW_CHARS,
        );
  // The markers and the preview a decision rests on come from the reply that
  // carries it, never from whichever reply happens to come last.
  const selectedIndex = trustedOutcomeIndex ?? outcomeIndex;
  const selected =
    selectedIndex === null ? undefined : input.comments[selectedIndex];
  const { markers, truncated } = extractMarkers(
    selected,
    input.redacted,
    input.redactBody,
  );
  const outcomeSummary =
    selected === undefined
      ? null
      : previewLines(
          commentBodyText(selected, input.redacted, false, input.redactBody),
          REPLY_PREVIEW_CHARS,
        );
  const openingSummary = firstMeaningfulLine(
    openingBody,
    OPENING_PREVIEW_CHARS,
  );
  const reasons = fullReadReasons(input, {
    trustedOutcome: fields.trustedOutcome,
    outcome: fields.outcome,
    laterUnverified,
    markersTruncated: truncated,
    selectedIndex,
    shown: [
      [0, openingSummary],
      [selectedIndex, outcomeSummary],
      [input.comments.length - 1, lastReplySummary],
    ],
  });

  return {
    threadId: input.threadId,
    redacted: input.redacted || undefined,
    confirmedHumanStarted: input.confirmedHumanStarted,
    startedByBot: input.startedByBot,
    ...fields,
    // A later outcome reply whose author permission could not be read (`null`,
    // never `false`) may have superseded the trusted outcome, even with the
    // same token: say so, rather than letting the older reply read as the
    // thread's current decision.
    ...(laterUnverified ? { outcomeUnverified: true } : {}),
    ...(reasons.length > 0
      ? { fullReadRequired: true, fullReadReasons: reasons }
      : {}),
    path: input.path,
    line: input.line,
    startLine: input.startLine,
    diffSide: input.diffSide,
    startDiffSide: input.startDiffSide,
    isResolved: true,
    isOutdated: input.isOutdated,
    url: input.url,
    commentsTruncated: input.commentsTruncated,
    commentCount: input.comments.length,
    resolvedSummary: true,
    markers,
    ...(truncated ? { markersTruncated: true } : {}),
    ...(input.codeScanning === undefined
      ? {}
      : { codeScanning: input.codeScanning }),
    openingSummary,
    lastReplySummary,
    outcomeSummary,
  };
}

/** Format one comment for the full thread stream (stripping bot boilerplate unless `rawBodies`). */
export function formatThreadComment(
  c: SummarizableComment,
  historyOnly: boolean,
  rawBodies: boolean,
  redactBody: (body: string | null | undefined) => string | null,
) {
  const cleaned =
    c.body == null || rawBodies
      ? (c.body ?? null)
      : stripBotBoilerplate(c.body, c.author?.__typename === "Bot");
  return {
    author: c.author?.login ?? null,
    authorAssociation: c.authorAssociation ?? null,
    authorRepositoryWriter: c.authorRepositoryWriter ?? null,
    body: historyOnly ? redactBody(cleaned) : cleaned,
    url: historyOnly ? null : (c.url ?? null),
  };
}

export interface ThreadLineInput
  extends Omit<ResolvedThreadSummaryInput, "redacted"> {
  isResolved: boolean;
  historyOnly: boolean;
  resolvedSummary: boolean;
  rawBodies: boolean;
  codeScanning: unknown;
}

/** Format one NDJSON line for `list-unresolved-threads.ts`. */
export function formatThreadLine(input: ThreadLineInput): string {
  if (input.resolvedSummary && input.isResolved) {
    return JSON.stringify(
      summarizeResolvedThread({
        ...input,
        redacted: input.historyOnly,
      }),
    );
  }
  return JSON.stringify({
    threadId: input.threadId,
    redacted: input.historyOnly || undefined,
    confirmedHumanStarted: input.confirmedHumanStarted,
    startedByBot: input.startedByBot,
    path: input.path,
    line: input.line,
    startLine: input.startLine,
    diffSide: input.diffSide,
    startDiffSide: input.startDiffSide,
    isResolved: input.isResolved,
    isOutdated: input.isOutdated,
    url: input.url,
    commentsTruncated: input.commentsTruncated,
    codeScanning: input.codeScanning,
    comments: input.comments.map((c) =>
      formatThreadComment(
        c,
        input.historyOnly,
        input.rawBodies,
        input.redactBody,
      ),
    ),
  });
}
