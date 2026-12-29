/**
 * Epic closure helpers: child census, tamper-evident acceptance verdict and
 * metadata readers, deterministic watermarks, and enveloped tracker records
 * (`epic-acceptance-meta`, `epic-accept-claim`, `epic-accept-request`).
 */
import { createHash } from "node:crypto";
import { failed, ok, type Outcome } from "../../../../plugin/shared/outcome.ts";
import {
  decodeMarker,
  encodeMarker,
  type Envelope,
  type ReadCode,
} from "../../../../plugin/shared/records/envelope.ts";
import {
  EPIC_ACCEPTANCE_META_PAYLOAD_SHAPE,
  EPIC_ACCEPT_CLAIM_PAYLOAD_SHAPE,
  EPIC_ACCEPT_REQUEST_PAYLOAD_SHAPE,
  type EPIC_VERDICTS,
} from "../../../../plugin/shared/records/marker-shapes.ts";
import { type Infer, matches } from "../../../../plugin/shared/shapes.ts";
import { isoFromMs, parseMs } from "../../../../plugin/shared/time.ts";

/** The closed and open children counted by the epic census. */
export function epicChildCensus<T>(
  children: readonly T[],
  stateOf: (child: T) => string,
): { completed: T[]; abandoned: T[]; open: T[]; finishedButOpen: boolean } {
  const completed: T[] = [];
  const abandoned: T[] = [];
  const open: T[] = [];
  for (const child of children) {
    const state = stateOf(child);
    if (state === "completed") completed.push(child);
    else if (
      state === "canceled" ||
      state === "duplicate" ||
      state === "abandoned"
    )
      abandoned.push(child);
    else open.push(child);
  }
  return {
    completed,
    abandoned,
    open,
    finishedButOpen: children.length > 0 && open.length === 0,
  };
}

const VERDICT_MARKER =
  /^<!--\s*epic-acceptance-verdict:\s*(ACCEPT-WITH-FOLLOWUPS|ACCEPT|REJECT)\s*-->$/;

export const EPIC_WAIVER_MARKER = "<!-- jig:epic-waiver -->";

/** The marker of each comment the sweep writes to close an epic: its confirmation's digest, then what else tells the comment apart. */
export const epicClosingMarker = (...names: string[]) =>
  `<!-- jig:epic-closing ${names.join(" ")} -->`;
export const EPIC_ACCEPTANCE_META_MARKER = "jig-epic-acceptance";
export const EPIC_ACCEPT_CLAIM_MARKER = "jig-epic-accept-claim";
export const EPIC_ACCEPT_REQUEST_MARKER = "jig-epic-accept-request";

export type EpicVerdict = (typeof EPIC_VERDICTS)[number];
export type EpicVerdictReading = EpicVerdict | "invalid";

export type EpicAcceptanceMetaPayload = Infer<
  typeof EPIC_ACCEPTANCE_META_PAYLOAD_SHAPE
>;
export type EpicAcceptClaimPayload = Infer<
  typeof EPIC_ACCEPT_CLAIM_PAYLOAD_SHAPE
>;
export type EpicAcceptRequestPayload = Infer<
  typeof EPIC_ACCEPT_REQUEST_PAYLOAD_SHAPE
>;

const VERDICT_TIE_RANK: Record<EpicVerdictReading, number> = {
  ACCEPT: 0,
  "ACCEPT-WITH-FOLLOWUPS": 1,
  REJECT: 2,
  invalid: 3,
};

export interface TrustedComment {
  body: string;
  trusted: boolean;
  /** True when the author's write permission could not be verified. */
  unverifiedAuthority?: boolean;
  /** `null` when permission could not be read; `false` for a verified non-writer. */
  authorRepositoryWriter?: boolean | null;
  /**
   * True for the adapter's own write whose permission the forge cannot read
   * (its app bot token's, or an author the forge names no login for). The
   * read-back proves the adapter wrote the comment, so it authorizes the
   * adapter's own records (a waiver) and never a person's verdict.
   */
  ownReadBack?: boolean;
}

export interface DatedComment extends TrustedComment {
  id?: string;
  url?: string;
  createdAt: string;
  editedAt?: string | null;
}

/**
 * How a comment's author stands against the repository: a verified writer,
 * a verified non-writer, an unreadable permission, or the adapter's own
 * read-back. One derivation, so no reader can classify the same comment
 * differently (`read-back` never counts as the verified non-writer a
 * skipped comment stands for).
 */
type CommentAuthority =
  | "verified-writer"
  | "verified-non-writer"
  | "unreadable"
  | "read-back";

function commentAuthority(comment: TrustedComment): CommentAuthority {
  if (comment.ownReadBack === true && comment.trusted) return "read-back";
  if (
    comment.unverifiedAuthority === true ||
    comment.authorRepositoryWriter === null
  )
    return "unreadable";
  if (!comment.trusted || comment.authorRepositoryWriter === false)
    return "verified-non-writer";
  return "verified-writer";
}

/**
 * Whether a verdict comment's author cannot supply one: an unreadable
 * permission, and the adapter's own read-back too, which proves the adapter
 * wrote the comment and says nothing about the person whose verdict it is.
 */
function isUnverifiedAuthor(comment: TrustedComment): boolean {
  const authority = commentAuthority(comment);
  return authority === "unreadable" || authority === "read-back";
}

/** Whether the comment may supply a write-verified verdict: a verified writer only. */
function isVerifiedWriter(comment: TrustedComment): boolean {
  return commentAuthority(comment) === "verified-writer";
}

/**
 * Whether the comment may supply a write-verified waiver: a verified writer,
 * or the adapter's own read-back of the waiver it posted. A person's verdict
 * never reads back that way, so authorship still authorizes no verdict.
 */
function isWaiverWriter(comment: TrustedComment): boolean {
  const authority = commentAuthority(comment);
  return authority === "verified-writer" || authority === "read-back";
}

function lastLineVerdict(body: string): EpicVerdict | undefined {
  const lastLine = body.split("\n").at(-1) ?? "";
  return VERDICT_MARKER.exec(lastLine.trim())?.[1] as EpicVerdict | undefined;
}

/**
 * Whether a comment still carries an acceptance verdict's own evidence
 * without ending in its marker: a marker a later line displaced, or the
 * paired `epic-acceptance-meta` envelope left after the verdict line was
 * removed. Either way the comment was written as a verdict, so it stays in
 * the ordering as invalid rather than disappearing.
 */
function carriesVerdictEvidence(body: string): boolean {
  if (countMarkerOpenings(body, META_OPENING) > 0) return true;
  for (const line of body.split("\n"))
    if (VERDICT_MARKER.exec(line.trim()) !== null) return true;
  return false;
}

/** An edited verdict whose last-line marker was removed or displaced. */
function displacedVerdict(comment: DatedComment): EvaluatedVerdict | null {
  if (comment.editedAt === undefined || comment.editedAt === null) return null;
  const time = parseVerdictTime(comment);
  if (!time.ok) return time.invalid;
  return invalidVerdict(
    comment,
    time.effectiveMs,
    time.effectiveAt,
    isUnverifiedAuthor(comment)
      ? "verdict comment author write permission could not be verified"
      : "epic acceptance comment no longer ends with its last-line verdict marker",
  );
}

/**
 * An edited verdict that still ends in a verdict marker but carries another
 * one before it: appending a second marker leaves the verdict the comment
 * was written as displaced. It stays in the ordering as invalid rather than
 * letting the appended marker win, as a removed marker does.
 */
function appendedVerdict(comment: DatedComment): EvaluatedVerdict | undefined {
  const time = parseVerdictTime(comment);
  if (!time.ok || !time.hasEditedAt) return undefined;
  const lines = comment.body.split("\n");
  lines.pop();
  if (!lines.some((line) => VERDICT_MARKER.exec(line.trim()) !== null))
    return undefined;
  return invalidVerdict(
    comment,
    time.effectiveMs,
    time.effectiveAt,
    isUnverifiedAuthor(comment)
      ? "verdict comment author write permission could not be verified"
      : "epic acceptance comment was edited to carry more than one verdict marker",
  );
}

/**
 * An edited comment that ends in an accepting verdict but carries no
 * `epic-acceptance-meta` envelope: removing a metadata-backed verdict's
 * envelope and replacing its marker with an accepting one would otherwise
 * read as a legacy acceptance. Only an unedited comment can accept without
 * metadata, so a rejection still blocks closure either way.
 */
function removedMetaVerdict(
  comment: DatedComment,
  verdict: EpicVerdict,
): EvaluatedVerdict | undefined {
  if (!verdict.startsWith("ACCEPT")) return undefined;
  if (countMarkerOpenings(comment.body, META_OPENING) > 0) return undefined;
  const time = parseVerdictTime(comment);
  if (!time.ok || !time.hasEditedAt) return undefined;
  return invalidVerdict(
    comment,
    time.effectiveMs,
    time.effectiveAt,
    isUnverifiedAuthor(comment)
      ? "verdict comment author write permission could not be verified"
      : "epic acceptance comment was edited and carries no acceptance metadata",
  );
}

function normalizeTrackerKey(key: string): string {
  const trimmed = key.trim();
  const repoMatch = /^([^/\s]+\/[^#\s]+)#([1-9]\d*)$/.exec(trimmed);
  if (repoMatch !== null)
    return `${(repoMatch[1] as string).toLowerCase()}#${repoMatch[2]}`;
  if (/^#[1-9]\d*$/.test(trimmed)) return trimmed;
  const teamMatch = /^([A-Za-z][A-Za-z0-9]*)-([1-9]\d*)$/.exec(trimmed);
  if (teamMatch !== null)
    return `${(teamMatch[1] as string).toUpperCase()}-${teamMatch[2]}`;
  return trimmed;
}

function countMarkerOpenings(body: string, opening: RegExp): number {
  const text = body.replaceAll("\r", "");
  return text.match(opening)?.length ?? 0;
}

const META_OPENING = new RegExp(
  `<!--\\s*${EPIC_ACCEPTANCE_META_MARKER}(?:(?=-->)|(?![A-Za-z0-9_-]))`,
  "g",
);
const CLAIM_OPENING = new RegExp(
  `<!--\\s*${EPIC_ACCEPT_CLAIM_MARKER}(?:(?=-->)|(?![A-Za-z0-9_-]))`,
  "g",
);
const REQUEST_OPENING = new RegExp(
  `<!--\\s*${EPIC_ACCEPT_REQUEST_MARKER}(?:(?=-->)|(?![A-Za-z0-9_-]))`,
  "g",
);

export interface RecordHeaderInput {
  key: string;
  writer: Envelope["writer"];
  at: string;
  generation?: number;
}

export function encodeEpicAcceptanceMeta(
  header: RecordHeaderInput,
  payload: EpicAcceptanceMetaPayload,
): string {
  return encodeMarker(
    EPIC_ACCEPTANCE_META_MARKER,
    { kind: "epic-acceptance-meta", v: 1, ...header },
    payload,
  );
}

export function encodeEpicAcceptClaim(
  header: RecordHeaderInput,
  payload: EpicAcceptClaimPayload,
): string {
  return encodeMarker(
    EPIC_ACCEPT_CLAIM_MARKER,
    { kind: "epic-accept-claim", v: 1, ...header },
    payload,
  );
}

export function encodeEpicAcceptRequest(
  header: RecordHeaderInput,
  payload: EpicAcceptRequestPayload,
): string {
  return encodeMarker(
    EPIC_ACCEPT_REQUEST_MARKER,
    { kind: "epic-accept-request", v: 1, ...header },
    payload,
  );
}

export type EpicRecordReadCode =
  | ReadCode
  | "duplicate-marker"
  | "bad-payload"
  | "key-mismatch";

function decodeTrackerRecord<T>(
  body: string,
  marker: string,
  opening: RegExp,
  kind: string,
  shape: { schema: unknown; _type?: T },
  expectedKey?: string,
): Outcome<{ envelope: Envelope; payload: T }, EpicRecordReadCode> {
  const openings = countMarkerOpenings(body, opening);
  if (openings > 1)
    return failed(
      "duplicate-marker",
      `comment carries ${openings} ${marker} markers`,
    );
  const decoded = decodeMarker(body, marker, kind);
  if (!decoded.ok) return decoded;
  if (!matches(shape as Parameters<typeof matches>[0], decoded.value.payload))
    return failed("bad-payload", `${kind} payload does not match its schema`);
  if (
    expectedKey !== undefined &&
    normalizeTrackerKey(decoded.value.envelope.key) !==
      normalizeTrackerKey(expectedKey)
  )
    return failed(
      "key-mismatch",
      `${kind} key ${decoded.value.envelope.key} does not match ${expectedKey}`,
    );
  return ok({
    envelope: decoded.value.envelope,
    payload: decoded.value.payload as T,
  });
}

export function readEpicAcceptanceMeta(
  body: string,
  expectedKey?: string,
): Outcome<
  { envelope: Envelope; payload: EpicAcceptanceMetaPayload },
  EpicRecordReadCode
> {
  return decodeTrackerRecord(
    body,
    EPIC_ACCEPTANCE_META_MARKER,
    META_OPENING,
    "epic-acceptance-meta",
    EPIC_ACCEPTANCE_META_PAYLOAD_SHAPE,
    expectedKey,
  );
}

export function readEpicAcceptClaim(
  body: string,
  expectedKey?: string,
): Outcome<
  { envelope: Envelope; payload: EpicAcceptClaimPayload },
  EpicRecordReadCode
> {
  const read = decodeTrackerRecord<EpicAcceptClaimPayload>(
    body,
    EPIC_ACCEPT_CLAIM_MARKER,
    CLAIM_OPENING,
    "epic-accept-claim",
    EPIC_ACCEPT_CLAIM_PAYLOAD_SHAPE,
    expectedKey,
  );
  if (!read.ok) return read;
  if (!Number.isFinite(parseMs(read.value.payload.leaseExpiresAt)))
    return failed("bad-payload", "epic-accept-claim leaseExpiresAt is invalid");
  if (
    read.value.payload.endedAt !== undefined &&
    read.value.payload.endedAt !== null &&
    !Number.isFinite(parseMs(read.value.payload.endedAt))
  )
    return failed("bad-payload", "epic-accept-claim endedAt is invalid");
  return read;
}

export function readEpicAcceptRequest(
  body: string,
  expectedKey?: string,
): Outcome<
  { envelope: Envelope; payload: EpicAcceptRequestPayload },
  EpicRecordReadCode
> {
  return decodeTrackerRecord(
    body,
    EPIC_ACCEPT_REQUEST_MARKER,
    REQUEST_OPENING,
    "epic-accept-request",
    EPIC_ACCEPT_REQUEST_PAYLOAD_SHAPE,
    expectedKey,
  );
}

interface EvaluatedVerdict {
  effectiveMs: number;
  effectiveAt: string | null;
  reading: EpicVerdictReading;
  reason?: string;
  meta?: EpicAcceptanceMetaPayload;
  envelope?: Envelope;
  comment: DatedComment;
}

function invalidVerdict(
  comment: DatedComment,
  effectiveMs: number,
  effectiveAt: string | null,
  reason: string,
): EvaluatedVerdict {
  return { effectiveMs, effectiveAt, reading: "invalid", reason, comment };
}

type ParsedVerdictTime =
  | { ok: true; effectiveMs: number; effectiveAt: string; hasEditedAt: boolean }
  | { ok: false; invalid: EvaluatedVerdict };

function parseVerdictTime(comment: DatedComment): ParsedVerdictTime {
  const createdMs = parseMs(comment.createdAt);
  if (!Number.isFinite(createdMs))
    return {
      ok: false,
      invalid: invalidVerdict(
        comment,
        Number.POSITIVE_INFINITY,
        null,
        "verdict comment has an unreadable createdAt timestamp",
      ),
    };
  const hasEditedAt =
    comment.editedAt !== undefined && comment.editedAt !== null;
  if (!hasEditedAt)
    return {
      ok: true,
      effectiveMs: createdMs,
      effectiveAt: isoFromMs(createdMs),
      hasEditedAt: false,
    };
  const editedMs = parseMs(comment.editedAt as string);
  if (!Number.isFinite(editedMs))
    return {
      ok: false,
      invalid: invalidVerdict(
        comment,
        Number.POSITIVE_INFINITY,
        null,
        "verdict comment has an unreadable editedAt timestamp",
      ),
    };
  if (editedMs < createdMs)
    return {
      ok: false,
      invalid: invalidVerdict(
        comment,
        createdMs,
        isoFromMs(createdMs),
        "verdict comment has editedAt earlier than createdAt",
      ),
    };
  return {
    ok: true,
    effectiveMs: editedMs,
    effectiveAt: isoFromMs(editedMs),
    hasEditedAt: true,
  };
}

function validateVerdictMeta(
  comment: DatedComment,
  verdict: EpicVerdict,
  time: { effectiveMs: number; effectiveAt: string; hasEditedAt: boolean },
  expectedKey?: string,
): EvaluatedVerdict {
  if (time.hasEditedAt)
    return invalidVerdict(
      comment,
      time.effectiveMs,
      time.effectiveAt,
      "epic acceptance comment was edited after posting (tracker editedAt is present)",
    );
  const read = readEpicAcceptanceMeta(comment.body, expectedKey);
  if (!read.ok)
    return invalidVerdict(
      comment,
      time.effectiveMs,
      time.effectiveAt,
      read.failure.reason,
    );
  if (read.value.payload.verdict !== verdict)
    return invalidVerdict(
      comment,
      time.effectiveMs,
      time.effectiveAt,
      `epic-acceptance-meta verdict (${read.value.payload.verdict}) disagrees with last-line marker (${verdict})`,
    );
  return {
    effectiveMs: time.effectiveMs,
    effectiveAt: time.effectiveAt,
    reading: verdict,
    meta: read.value.payload,
    envelope: read.value.envelope,
    comment,
  };
}

function evaluateVerdictComment(
  comment: DatedComment,
  verdict: EpicVerdict,
  requireMeta: boolean,
  expectedKey?: string,
): EvaluatedVerdict {
  const time = parseVerdictTime(comment);
  if (!time.ok) return time.invalid;
  if (isUnverifiedAuthor(comment))
    return invalidVerdict(
      comment,
      time.effectiveMs,
      time.effectiveAt,
      "verdict comment author write permission could not be verified",
    );
  if (requireMeta || countMarkerOpenings(comment.body, META_OPENING) > 0)
    return validateVerdictMeta(comment, verdict, time, expectedKey);
  return {
    effectiveMs: time.effectiveMs,
    effectiveAt: time.effectiveAt,
    reading: verdict,
    comment,
  };
}

function commentTieKey(comment: DatedComment): string {
  return comment.id ?? comment.url ?? "";
}

function isNewerVerdict(
  candidate: EvaluatedVerdict,
  current: EvaluatedVerdict | null,
): boolean {
  if (current === null) return true;
  if (candidate.effectiveMs !== current.effectiveMs)
    return candidate.effectiveMs > current.effectiveMs;
  const rankDiff =
    VERDICT_TIE_RANK[candidate.reading] - VERDICT_TIE_RANK[current.reading];
  if (rankDiff !== 0) return rankDiff > 0;
  return commentTieKey(candidate.comment) > commentTieKey(current.comment);
}

/** The verdict one comment carries, or `null` when it is no verdict comment. */
function commentVerdict(
  comment: DatedComment,
  requireMeta: boolean,
  expectedKey?: string,
): EvaluatedVerdict | null {
  const verdict = lastLineVerdict(comment.body);
  if (verdict === undefined) {
    // An edit to a verdict comment can remove its last-line marker or
    // append a line after it. The comment still carries the verdict it
    // was written as, so it enters the ordering as invalid instead of
    // disappearing and letting an older ACCEPT become the newest verdict.
    if (!carriesVerdictEvidence(comment.body)) return null;
    return displacedVerdict(comment);
  }
  // An edit can also append another verdict marker after the last line,
  // leaving the comment ending in a verdict that displaced the one it
  // carried. It enters the ordering as invalid rather than letting the
  // appended marker win.
  return (
    removedMetaVerdict(comment, verdict) ??
    appendedVerdict(comment) ??
    evaluateVerdictComment(comment, verdict, requireMeta, expectedKey)
  );
}

function selectNewestVerdict(
  comments: readonly DatedComment[],
  requireMeta: boolean,
  expectedKey?: string,
): EvaluatedVerdict | null {
  let newest: EvaluatedVerdict | null = null;
  for (const comment of comments) {
    // Skip verified non-writers so a reader without write permission cannot
    // stall an epic; unverifiable authors enter ordering and yield invalid.
    if (!isVerifiedWriter(comment) && !isUnverifiedAuthor(comment)) continue;
    const candidate = commentVerdict(comment, requireMeta, expectedKey);
    if (candidate !== null && isNewerVerdict(candidate, newest))
      newest = candidate;
  }
  return newest;
}

/**
 * Resolve the newest epic acceptance verdict independently of tracker order,
 * failing closed on edited/tampered metadata, unreadable or inverted
 * timestamps, and unverifiable authors without falling back to older verdicts.
 */
export function newestEpicVerdict(
  comments: readonly DatedComment[],
  expectedKey?: string,
): EpicVerdictReading | null {
  return selectNewestVerdict(comments, false, expectedKey)?.reading ?? null;
}

export type EpicAcceptanceReading =
  | { status: "none" }
  | { status: "invalid"; reason: string; comment: DatedComment }
  | {
      status: "valid";
      verdict: EpicVerdict;
      meta: EpicAcceptanceMetaPayload;
      envelope: Envelope;
      effectiveAt: string;
      comment: DatedComment;
    };

/**
 * Read and validate the newest write-verified epic acceptance verdict paired
 * with its `epic-acceptance-meta` envelope from the same unedited comment.
 */
export function newestEpicAcceptance(
  comments: readonly DatedComment[],
  expectedKey?: string,
): EpicAcceptanceReading {
  const newest = selectNewestVerdict(comments, true, expectedKey);
  if (newest === null) return { status: "none" };
  if (
    newest.reading === "invalid" ||
    newest.meta === undefined ||
    newest.envelope === undefined ||
    newest.effectiveAt === null
  )
    return {
      status: "invalid",
      reason: newest.reason ?? "newest acceptance verdict is invalid",
      comment: newest.comment,
    };
  return {
    status: "valid",
    verdict: newest.reading,
    meta: newest.meta,
    envelope: newest.envelope,
    effectiveAt: newest.effectiveAt,
    comment: newest.comment,
  };
}

const CANONICAL_STATE_TYPES = new Set([
  "completed",
  "canceled",
  "duplicate",
  "started",
  "unstarted",
  "backlog",
  "triage",
]);

const TERMINAL_STATE_TYPES = new Set(["completed", "canceled", "duplicate"]);

export type ChildDisposition =
  | "completed"
  | "abandoned"
  | "person-check"
  | "extractable-tail"
  | "incomplete";

const CHILD_DISPOSITIONS = new Set<ChildDisposition>([
  "completed",
  "abandoned",
  "person-check",
  "extractable-tail",
  "incomplete",
]);

export interface WatermarkChildInput {
  key: string;
  stateType: string;
  disposition: ChildDisposition;
  /** Immutable terminal transition timestamp from a batch tracker read (`null`/absent while open). */
  terminalAt?: string | null | undefined;
}

export interface ChildWatermarkOptions {
  /** False when the tracker adapter cannot supply immutable terminal transition timestamps. */
  terminalTimestampsAvailable?: boolean;
}

export type WatermarkFailureCode =
  | "terminal-timestamp-unavailable"
  | "missing-terminal-timestamp"
  | "invalid-terminal-timestamp"
  | "invalid-state-type"
  | "invalid-disposition"
  | "duplicate-child-key";

interface WatermarkEntry {
  key: string;
  stateType: string;
  disposition: ChildDisposition;
  terminalRef: string | null;
}

function terminalRefFor(
  key: string,
  stateType: string,
  terminalAt: string | null | undefined,
  available: boolean,
): Outcome<string | null, WatermarkFailureCode> {
  if (!TERMINAL_STATE_TYPES.has(stateType)) return ok(null);
  if (!available)
    return failed(
      "terminal-timestamp-unavailable",
      `tracker cannot supply immutable terminal transition timestamps for closed child ${key}`,
    );
  if (terminalAt === undefined || terminalAt === null)
    return failed(
      "missing-terminal-timestamp",
      `closed child ${key} (${stateType}) has no immutable terminal transition timestamp`,
    );
  const ms = parseMs(terminalAt);
  if (!Number.isFinite(ms))
    return failed(
      "invalid-terminal-timestamp",
      `closed child ${key} has an unreadable terminal transition timestamp`,
    );
  return ok(`${stateType}:${isoFromMs(ms)}`);
}

function buildWatermarkEntry(
  child: WatermarkChildInput,
  available: boolean,
): Outcome<WatermarkEntry, WatermarkFailureCode> {
  const key = normalizeTrackerKey(child.key);
  const stateType = child.stateType.trim().toLowerCase();
  if (!CANONICAL_STATE_TYPES.has(stateType))
    return failed(
      "invalid-state-type",
      `child ${key} has unrecognized stateType ${JSON.stringify(child.stateType)}`,
    );
  if (!CHILD_DISPOSITIONS.has(child.disposition))
    return failed(
      "invalid-disposition",
      `child ${key} has unrecognized disposition ${JSON.stringify(child.disposition)}`,
    );
  const ref = terminalRefFor(key, stateType, child.terminalAt, available);
  if (!ref.ok) return ref;
  return ok({
    key,
    stateType,
    disposition: child.disposition,
    terminalRef: ref.value,
  });
}

/**
 * Deterministic SHA-256 digest binding an acceptance verdict to the exact child
 * membership, canonical states, dispositions, and immutable terminal transition
 * generations without depending on mutable `updatedAt` timestamps.
 */
export function childWatermark(
  children: readonly WatermarkChildInput[],
  options: ChildWatermarkOptions = {},
): Outcome<string, WatermarkFailureCode> {
  const available = options.terminalTimestampsAvailable !== false;
  const entries: WatermarkEntry[] = [];
  const seen = new Set<string>();

  for (const child of children) {
    const entry = buildWatermarkEntry(child, available);
    if (!entry.ok) return entry;
    if (seen.has(entry.value.key))
      return failed(
        "duplicate-child-key",
        `duplicate child key in watermark input: ${entry.value.key}`,
      );
    seen.add(entry.value.key);
    entries.push(entry.value);
  }

  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const canonical = JSON.stringify(entries);
  const hash = createHash("sha256").update(canonical).digest("hex");
  return ok(`sha256:${hash}`);
}

/** Deterministic SHA-256 digest of an epic's description with normalized line endings and trimmed trailing whitespace. */
export function epicDescHash(description: string): string {
  const normalized = description
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trimEnd();
  return `sha256:${createHash("sha256").update(normalized).digest("hex")}`;
}

const WAIVER_REPLY = /^Epic closure accepted in <https:\/\/[^<>\s]+>\.$/;

/**
 * A recorded waiver links the person's reply and carries its marker as the
 * last line. It counts from a verified writer and from the adapter's own
 * read-back of the waiver it posted, whose linked reply the sweep verifies
 * separately.
 */
export function hasEpicWaiver(
  comments: readonly TrustedComment[],
  replyUrl?: string,
): boolean {
  return comments.some((comment) => {
    if (!isWaiverWriter(comment)) return false;
    const lines = comment.body.trimEnd().split("\n");
    return (
      lines.pop()?.trim() === EPIC_WAIVER_MARKER &&
      lines.some((line) =>
        replyUrl === undefined
          ? WAIVER_REPLY.test(line.trim())
          : line.trim() === `Epic closure accepted in <${replyUrl}>.`,
      )
    );
  });
}
