/** One interpretation of a person's answer for every reader of parked work. */
import { createHash } from "node:crypto";
import {
  digestClaims,
  splitAnswerDigest,
} from "../../../../../../plugin/shared/decisions/digest.ts";
import { normalizeAnswerText } from "../../../../../../plugin/shared/decisions/answer-normalize.ts";
import { choiceInText } from "../../../../../../plugin/shared/decision-card.ts";
import {
  renderParkedDecision,
  type ParkedDecision,
} from "../../../../../../plugin/shared/decisions/park.ts";
import type { VerifiedAuthor } from "../../../../../../plugin/shared/trusted-authors.ts";
import {
  redact,
  redactStrings,
} from "../../../../../../plugin/shared/redact.ts";
import { answerTextFault, withoutAnswerRecord } from "./answer-comment.ts";
import type { ParkedItem } from "./state/schema.ts";
import type { PendingAnswer, AnswerChoice } from "./state/pass-handoff.ts";
import { parseDecisionRecord } from "./state/framed-park.ts";
import { recordOptions, recordSteps } from "./state/park-frame.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";

export interface CommentLike extends VerifiedAuthor {
  author: string;
  association: string;
  at: string;
  editedAt?: string | null;
  url: string;
  body: string;
}

/** Edited comments are new answers; an unreadable edit time never falls back. */
export function answerTime(c: CommentLike): string {
  return c.editedAt ?? c.at;
}

/** The sole author and script-comment guard for answers. */
export function isAnswer(c: CommentLike, after: number): boolean {
  return (
    c.authorRepositoryWriter === true &&
    c.author !== "" &&
    parseMs(answerTime(c)) > after &&
    !/^\*\*(accepted|rejected|wont-fix|deferred|moot)\*\*/.test(c.body) &&
    !withoutAnswerRecord(c.body).includes("<!--")
  );
}

/**
 * Whether `read` would take something from `c` were its author a writer,
 * while that permission could not be read. A decision made without such a
 * comment could drop a person's objection, so its reader treats it as unread.
 */
export function unverifiedAuthority(
  c: CommentLike,
  read: (asWriter: CommentLike) => unknown,
): boolean {
  return (
    c.authorRepositoryWriter === null &&
    (read({ ...c, authorRepositoryWriter: true }) ?? null) !== null
  );
}

/** Only lines outside fenced examples can address a parked key. */
function linesOutsideFences(body: string): string[] {
  let fence = "";
  const out: string[] = [];
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    const marker = /^(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    if (fence === "") {
      if (marker !== "") fence = marker;
      else out.push(raw);
    } else if (
      marker[0] === fence[0] &&
      marker.length >= fence.length &&
      line.slice(marker.length).trim() === ""
    )
      fence = "";
  }
  return out;
}

function indented(raw: string): boolean {
  return /^( {4}|\t)/.test(raw.replace(/^ {0,3}(?=\t)/, ""));
}

/** Match a `<keyword> <key>:` prefix with a case-insensitive keyword and exact key. */
function matchesKeyedPrefix(line: string, prefix: string): boolean {
  const space = prefix.indexOf(" ");
  if (space < 1) return line.startsWith(prefix);
  const keyword = prefix.slice(0, space + 1);
  return (
    line.slice(0, keyword.length).toLowerCase() === keyword.toLowerCase() &&
    line.startsWith(prefix.slice(space + 1), keyword.length)
  );
}

/** Kept for callers that read historical free-answer lines. */
function isAnswerLine(raw: string, line: string, prefix: string): boolean {
  return (
    !indented(raw) &&
    matchesKeyedPrefix(line, prefix) &&
    line.slice(prefix.length).trim() !== ""
  );
}

export function answersKey(body: string, key: string): boolean {
  const prefix = `answer ${key}:`;
  return linesOutsideFences(body).some((raw) =>
    isAnswerLine(raw, raw.trim(), prefix),
  );
}

interface Line {
  kind: "answer" | "note";
  key: string;
  text: string;
}

/**
 * Read one companion line without guessing where a colon-bearing key ends.
 *
 * A `: ` separator is unambiguous. Without it, accept only one possible
 * split: interpreting multiple compact colons independently can associate a
 * note with the wrong parked item. Scan once so an untrusted long line cannot
 * turn this admission check into quadratic work.
 */
function companionLine(raw: string): Line | null {
  if (indented(raw)) return null;
  const m = /^(answer|note) (.+)$/i.exec(raw.trim());
  if (m === null) return null;
  const rest = m[2] ?? "";
  const kind = m[1]?.toLowerCase() as Line["kind"];
  const compactDelimiter = rest.indexOf(":");
  const spacedDelimiter = rest.search(/:\s/);
  const delimiter =
    spacedDelimiter >= 0 && !/\s/.test(rest.slice(0, spacedDelimiter))
      ? spacedDelimiter
      : compactDelimiter;
  if (delimiter < 1 || /\s/.test(rest.slice(0, delimiter))) return null;
  const textStart = delimiter + 1;
  if (textStart >= rest.length) return null;

  const laterColon = rest.indexOf(":", textStart);
  if (
    laterColon >= 0 &&
    delimiter === compactDelimiter &&
    !/\s/.test(rest.slice(textStart, laterColon))
  )
    return null;

  return {
    kind,
    key: rest.slice(0, delimiter),
    text: rest.slice(textStart).trimStart(),
  };
}

function addressedLine(raw: string, knownKey?: string): Line | null {
  if (indented(raw)) return null;
  const m = /^(answer|note) (.+)$/i.exec(raw.trim());
  if (m === null) return null;
  const rest = m[2] ?? "";
  const delimiter =
    knownKey !== undefined && rest.startsWith(`${knownKey}:`)
      ? knownKey.length
      : rest.indexOf(":");
  const key = rest.slice(0, delimiter);
  const text = rest.slice(delimiter + 1).trimStart();
  return delimiter < 1 || /\s/.test(key) || !/^\S/.test(text)
    ? null
    : {
        kind: m[1]?.toLowerCase() as Line["kind"],
        key,
        text,
      };
}

/** Notification quotes are removed only when their exact text is known. */
function answerLines(item: ParkedItem, body: string): string[] {
  const known = new Set(
    [
      redact(item.reason),
      ...(item.decision === undefined
        ? []
        : renderParkedDecision(redactStrings(item.decision)).split("\n")),
      ...(item.record === undefined ? [] : redact(item.record).split("\n")),
    ]
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return withoutAnswerRecord(body)
    .replaceAll("\r", "")
    .split("\n")
    .filter((raw) => {
      const line = raw.trim();
      if (line === "") return false;
      if (indented(raw)) return true;
      const quote = /^>\s?(.*)$/.exec(line)?.[1];
      return quote === undefined || !known.has(quote.trim());
    });
}

/** Whether a line opens with this item's own answer or note key. */
function hasKnownKey(raw: string, knownKey: string): boolean {
  const text = raw.trim();
  return (
    matchesKeyedPrefix(text, `answer ${knownKey}:`) ||
    matchesKeyedPrefix(text, `note ${knownKey}:`)
  );
}

/** Record another item's companion line once; false when it is malformed or repeated. */
function recordCompanion(
  raw: string,
  answers: Set<string>,
  notes: Set<string>,
): boolean {
  const companion = companionLine(raw);
  if (companion === null || answerTextFault(companion.text) !== null)
    return false;
  const seen = companion.kind === "answer" ? answers : notes;
  if (seen.has(companion.key)) return false;
  seen.add(companion.key);
  return true;
}

/** Record this item's answer or note once; false when it is malformed or repeated. */
function recordAddressed(
  raw: string,
  knownKey: string,
  answers: Map<string, string>,
  notes: Map<string, string>,
): boolean {
  const line = addressedLine(raw, knownKey);
  if (line === null || answerTextFault(line.text) !== null) return false;
  const map = line.kind === "answer" ? answers : notes;
  if (map.has(line.key)) return false;
  map.set(line.key, line.text);
  return true;
}

/** Read keyed lines once, rejecting duplicates, prose and orphaned notes. */
function addressedAnswers(
  lines: string[],
  knownKey: string,
  allowOtherKeys: boolean,
): {
  answers: Map<string, string>;
  notes: Map<string, string>;
} | null {
  const answers = new Map<string, string>();
  const notes = new Map<string, string>();
  const companionAnswers = new Set<string>();
  const companionNotes = new Set<string>();
  for (const raw of lines) {
    const otherKey =
      allowOtherKeys &&
      !hasKnownKey(raw, knownKey) &&
      /^(answer|note) \S+:/i.test(raw.trim());
    const ok = otherKey
      ? recordCompanion(raw, companionAnswers, companionNotes)
      : recordAddressed(raw, knownKey, answers, notes);
    if (!ok) return null;
  }
  if ([...notes.keys()].some((k) => !answers.has(k))) return null;
  if ([...companionNotes].some((key) => !companionAnswers.has(key)))
    return null;
  return { answers, notes };
}

/** Whole-comment grammar, narrowed to this item's single answer on a thread. */
function bareThreadText(
  lines: string[],
  key: string,
): { text: string; note?: string } | null {
  const first = lines[0] ?? "";
  const note = lines.length === 2 ? addressedLine(lines[1] ?? "", key) : null;
  if (
    (lines.length !== 1 && (note?.kind !== "note" || note.key !== key)) ||
    indented(first) ||
    addressedLine(first) !== null ||
    answerTextFault(first.trim()) !== null ||
    (note !== null && answerTextFault(note.text) !== null)
  )
    return null;
  return { text: first.trim(), ...(note === null ? {} : { note: note.text }) };
}

function structuredText(
  lines: string[],
  key: string,
  place: "thread" | "conversation",
): { text: string; note?: string } | null {
  const bare = place === "thread" ? bareThreadText(lines, key) : null;
  if (bare !== null) return bare;
  const keyed = addressedAnswers(lines, key, place === "conversation");
  if (keyed === null) return null;
  const { answers, notes } = keyed;
  if (place === "thread" && (answers.size !== 1 || !answers.has(key)))
    return null;
  const text = answers.get(key);
  const note = notes.get(key);
  return text === undefined
    ? null
    : { text, ...(note === undefined ? {} : { note }) };
}

function choiceFromText(
  item: ParkedItem,
  text: string,
  digest?: string,
  note?: string,
  allowRetiredHoldAlias = false,
): AnswerChoice | undefined {
  const call = answerDecision(item)?.call;
  if (call === undefined) return undefined;
  // Older parks predate the identity guard. Both private and public copies
  // stay free when redaction or normalization can hide which option is meant.
  if (
    call.options.some(
      (o) =>
        redact(o.name) !== o.name ||
        o.name.toLowerCase().includes("<redacted>"),
    )
  )
    return undefined;
  if (
    new Set(call.options.map((o) => normalizeAnswerText(o.name))).size !==
    call.options.length
  )
    return undefined;
  const chosen = choiceInText(
    text,
    call.options,
    (o) => o.id === call.recommended,
    allowRetiredHoldAlias,
  );
  if (chosen === null) return undefined;
  const { option, form } = chosen;
  return {
    option: option.name,
    recommended: option.id === call.recommended,
    form,
    ...(digest === undefined ? {} : { digest }),
    ...(note === undefined ? {} : { note }),
  };
}

function choiceOf(
  item: ParkedItem,
  text: string,
  note?: string,
  allowRetiredHoldAlias = false,
): AnswerChoice | undefined {
  const suffix = splitAnswerDigest(text);
  return choiceFromText(
    item,
    suffix.text,
    suffix.digest,
    note,
    allowRetiredHoldAlias,
  );
}

/**
 * Return digest-like identity claims from an answer which is not a complete
 * framing suffix. A chosen option may itself contain a digest-shaped token;
 * that text is option content, not an identity claim.
 */
function embeddedDigests(item: ParkedItem, text: string): string[] {
  const normalized = normalizeAnswerText(text);
  const call = answerDecision(item)?.call;
  const option =
    normalized.startsWith("choose ") && call !== undefined
      ? call.options.reduce<(typeof call.options)[number] | undefined>(
          (matched, candidate) => {
            const name = normalizeAnswerText(candidate.name);
            const rest = normalized.slice(7 + name.length);
            const matches =
              normalized.startsWith(`choose ${name}`) &&
              (rest.length === 0 || /^\s/.test(rest));
            return matches &&
              (matched === undefined ||
                name.length > normalizeAnswerText(matched.name).length)
              ? candidate
              : matched;
          },
          undefined,
        )
      : undefined;
  const scan =
    option === undefined
      ? normalized
      : `${normalized.slice(0, 7)}${normalized.slice(
          7 + normalizeAnswerText(option.name).length,
        )}`;
  return digestClaims(scan);
}

export function parseAnswerComment(
  item: ParkedItem,
  c: CommentLike,
  place: "thread" | "conversation",
  allowRetiredHoldAlias = false,
): PendingAnswer | null {
  if (item.at === undefined || !isAnswer(c, parseMs(item.at))) return null;
  const lines = answerLines(item, c.body);
  if (lines.length === 0) return null;
  // Notes alone, or non-empty lines addressed solely to other keys, never answer this item.
  if (
    lines.every((line) => {
      const keyed = addressedLine(line, item.key);
      return (
        keyed !== null && (keyed.kind === "note" || keyed.key !== item.key)
      );
    })
  )
    return null;
  if (
    place === "conversation" &&
    !answersKey(withoutAnswerRecord(c.body), item.key)
  )
    return null;
  const structured = structuredText(lines, item.key, place);
  // Inspect this item's lines before whole-comment grammar or option lookup:
  // an obsolete option or added prose must never turn a stale answer free.
  const digests = linesOutsideFences(lines.join("\n")).flatMap((raw) => {
    if (indented(raw)) return [];
    const keyed = addressedLine(raw, item.key);
    const text =
      keyed?.kind === "answer" && keyed.key === item.key
        ? keyed.text
        : place === "thread" && keyed === null
          ? raw.trim()
          : "";
    const suffix = splitAnswerDigest(text);
    // A terminal digest belongs to the framing only when what precedes it is
    // an actual structured choice. Otherwise every digest-looking token is an
    // identity claim: an obsolete framing must not fall through as free prose.
    if (
      suffix.digest !== undefined &&
      choiceFromText(
        item,
        suffix.text,
        undefined,
        undefined,
        allowRetiredHoldAlias,
      ) !== undefined
    )
      return [suffix.digest];
    return embeddedDigests(item, text);
  });
  const stale =
    item.digest !== undefined && digests.some((d) => d !== item.digest);
  const digest = digests.find((d) => d !== item.digest) ?? digests[0];
  const choice =
    stale || structured === null
      ? undefined
      : choiceOf(item, structured.text, structured.note, allowRetiredHoldAlias);
  return {
    author: c.author,
    at: answerTime(c),
    url: c.url,
    body: withoutAnswerRecord(c.body),
    bodyHash: createHash("sha256").update(c.body).digest("hex"),
    ...(digest === undefined ? {} : { digest }),
    ...(stale ? { stale: true as const } : {}),
    ...(choice === undefined ? {} : { choice }),
  };
}

/** A note cannot settle an item, but a reader can explain what the person left. */
export function noteWithoutAnswer(
  item: ParkedItem,
  c: CommentLike,
): string | null {
  if (item.at === undefined || !isAnswer(c, parseMs(item.at))) return null;
  const lines = answerLines(item, c.body);
  if (lines.length !== 1) return null;
  const line = addressedLine(lines[0] ?? "", item.key);
  return line?.kind === "note" &&
    line.key === item.key &&
    answerTextFault(line.text) === null
    ? line.text
    : null;
}

/**
 * The decision an answer to `item` is read against, or why there is none:
 * the item was parked before framing, its legacy decision record does not
 * read (with what is wrong with it), or the record names no single
 * recommended option. Old framed records use the same checked legacy reader
 * as their original park.
 */
function decisionReading(
  item: ParkedItem,
):
  | { decision: ParkedDecision }
  | { none: "unframed" | "no-recommendation" }
  | { problems: string[] } {
  if (item.decision !== undefined) return { decision: item.decision };
  if (item.record === undefined || item.class === undefined)
    return { none: "unframed" };
  const parsed = parseDecisionRecord(item.record, item.class);
  if ("problems" in parsed) return { problems: parsed.problems };
  const r = parsed.record;
  const options = recordOptions(r.Options, r.Recommended).map((o, i) => ({
    id: `o${i + 1}`,
    name: o.name,
    summary: o.changes ?? "",
    pay: [o.costs ?? ""],
    recommended: o.recommended,
  }));
  const recommended = options.filter((o) => o.recommended);
  const chosen = recommended.length === 1 ? recommended[0] : undefined;
  if (chosen === undefined) return { none: "no-recommendation" };
  return {
    decision: {
      schema: "parked-decision/v1",
      class: item.class,
      call: {
        id: "a",
        question: r.Question,
        options: options.map(({ recommended: _recommended, ...o }) => o),
        recommended: chosen.id,
        why: r.Recommended,
      },
      steps: recordSteps(r["Steps for a person"]),
      alreadyDone: r["Already done"],
    },
  };
}

/** The decision an answer to `item` is read against; `undefined` when `decisionReading` finds none. */
export function answerDecision(item: ParkedItem): ParkedDecision | undefined {
  const read = decisionReading(item);
  return "decision" in read ? read.decision : undefined;
}

/** Chronological order of answers, breaking ties identically across readers. */
function answerOrder(a: PendingAnswer, b: PendingAnswer): number {
  return (
    parseMs(a.at) - parseMs(b.at) ||
    a.url.localeCompare(b.url) ||
    (a.bodyHash ?? "").localeCompare(b.bodyHash ?? "")
  );
}

/** Each person's last word, with deterministic ordering across readers. */
export function latestAnswers(
  answers: readonly PendingAnswer[],
): PendingAnswer[] {
  const latest = new Map<string, PendingAnswer>();
  for (const answer of [...answers].sort(answerOrder))
    latest.set(answer.author.toLowerCase(), answer);
  return [...latest.values()].sort((a, b) =>
    a.author.toLowerCase().localeCompare(b.author.toLowerCase()),
  );
}

/** All free answers are handed on. Structured answers require agreement. */
export function disputedAnswers(answers: readonly PendingAnswer[]): boolean {
  if (answers.every((a) => a.choice === undefined)) return false;
  const first = answers[0]?.choice;
  return (
    first === undefined ||
    answers.some(
      (a) =>
        a.choice === undefined ||
        a.choice.option !== first.option ||
        a.choice.note !== first.note,
    )
  );
}
