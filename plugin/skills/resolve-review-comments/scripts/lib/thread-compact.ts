/**
 * Compacting and summarizing review-thread payloads for `list-unresolved-threads.ts`:
 *
 * 1. `stripBotBoilerplate`: removes collapsible bot walkthrough / duplicated
 *    AI-agent prompt `<details>` blocks from bot-authored comments while
 *    preserving core finding prose, severity/category tokens, committable
 *    suggestions, hidden HTML markers, and all human-authored comments verbatim.
 * 2. `summarizeResolvedThread`: builds a compact resolved-thread index record
 *    (`--resolved-summary`) carrying thread identity, file anchor, resolution
 *    outcome, trust, markers, human participation, and one-line previews
 *    instead of full multi-round comment bodies.
 */

const BOILERPLATE_SUMMARY =
  /prompt\s+for\s+ai\s+agents|analysis\s+chain|scripts\s+executed|learnings\s+used|code\s+graph\s+analysis|additional\s+context\s+used|recent\s+review\s+details|finishing\s+touches|walkthrough|sequence\s+diagram|\btips\b|thank\s+you\s+for\s+using/i;

const ACTIONABLE_BLOCK = /```suggestion\b|committable\s+suggestion/i;
const DETAILS_BLOCK =
  /<details\b[^>]*>\s*<summary\b[^>]*>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi;
const HTML_MARKER = /<!--[\s\S]*?-->/g;
const OUTCOME_OPENER =
  /^\*\*(accepted|rejected|wont-fix|deferred|moot)\*\*\s*(?:—|--|-|:)/;

const OPENING_PREVIEW_CHARS = 160;
const REPLY_PREVIEW_CHARS = 200;

/**
 * Strip collapsible bot walkthrough and duplicated AI-agent prompt blocks from
 * a bot-authored comment body. Human comments are returned untouched.
 */
export function stripBotBoilerplate(body: string, isBot: boolean): string {
  if (!isBot || body === "") return body;
  const cleaned = body.replace(
    DETAILS_BLOCK,
    (full, summary: string, inner: string) => {
      const heading = summary.replace(/<[^>]+>/g, " ").trim();
      if (!BOILERPLATE_SUMMARY.test(heading)) return full;
      if (ACTIONABLE_BLOCK.test(summary) || ACTIONABLE_BLOCK.test(inner))
        return full;
      const markers = full.match(HTML_MARKER);
      return markers ? markers.join("\n") : "";
    },
  );
  return cleaned.replace(/\n{3,}/g, "\n\n").trim();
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
  comments: readonly SummarizableComment[];
  redactBody: (body: string | null | undefined) => string | null;
}

function firstMeaningfulLine(text: string, maxChars: number): string {
  const withoutMarkers = text.replace(HTML_MARKER, " ");
  const lines = withoutMarkers
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) => line !== "" && !/^<[/]?(?:details|summary)\b/i.test(line),
    );
  const joined = (lines[0] ?? "").replace(/\s+/g, " ").trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(0, maxChars - 1))}…`;
}

function extractMarkers(
  comments: readonly SummarizableComment[],
  redacted: boolean,
  redactBody: (body: string | null | undefined) => string | null,
): string[] {
  const seen = new Set<string>();
  for (const c of comments) {
    const raw = redacted ? redactBody(c.body) : (c.body ?? "");
    if (!raw) continue;
    for (const match of raw.matchAll(HTML_MARKER)) {
      const marker = match[0].trim();
      if (marker !== "" && marker.length <= 200) seen.add(marker);
    }
  }
  return [...seen];
}

function latestOutcomeInfo(
  comments: readonly SummarizableComment[],
  confirmedHumanStarted: boolean,
) {
  let outcome: string | null = null;
  let outcomeAuthor: string | null = null;
  let outcomeAuthorRepositoryWriter: boolean | null = false;
  let humanParticipated = confirmedHumanStarted;

  for (const c of comments) {
    if (c.author?.__typename === "User") humanParticipated = true;
    const match = OUTCOME_OPENER.exec((c.body ?? "").trimStart());
    if (!match?.[1]) continue;
    outcome = match[1];
    outcomeAuthor = c.author?.login ?? null;
    outcomeAuthorRepositoryWriter = c.authorRepositoryWriter ?? false;
  }
  return {
    outcome,
    outcomeAuthor,
    outcomeAuthorRepositoryWriter,
    humanParticipated,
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

/**
 * Compact resolved-thread summary record for `--resolved-summary`.
 * Never leaks reply-capable handles when `redacted` is true.
 */
export function summarizeResolvedThread(
  input: ResolvedThreadSummaryInput,
): Record<string, unknown> {
  const info = latestOutcomeInfo(input.comments, input.confirmedHumanStarted);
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

  return {
    threadId: input.threadId,
    redacted: input.redacted || undefined,
    confirmedHumanStarted: input.confirmedHumanStarted,
    startedByBot: input.startedByBot,
    ...info,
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
    markers: extractMarkers(input.comments, input.redacted, input.redactBody),
    openingSummary: firstMeaningfulLine(openingBody, OPENING_PREVIEW_CHARS),
    lastReplySummary,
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
    authorRepositoryWriter: c.authorRepositoryWriter ?? false,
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
