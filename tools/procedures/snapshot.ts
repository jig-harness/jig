/**
 * Freezes one historical comparison for replay: the case as a check and a
 * judge may know it, what each required reader found in its two commits, and
 * one digest over both. The same case, readers and policy give the same
 * manifest and digest in every process, whatever the source repository became
 * since, so a result can be traced to exactly what it was given.
 *
 * - A case has the fields of `CaseInput` and no other. Any more, such as why
 *   it was chosen or what fixed it later, refuses it: an arm that could read
 *   that would be graded on a hint.
 * - Evidence is sanitized before a digest binds it. A value the policy names
 *   refuses the case. A credential shape or an address is masked, and what
 *   was masked is no longer complete.
 * - What is lacking is recorded as a gap and leaves the case incomplete. It
 *   is never taken for "nothing was found".
 * - A gap is a property of the case. When git itself fails a reader, by its
 *   deadline or for want of an object in this clone, there is no snapshot:
 *   another clone, or a second try, would give another one.
 */
import { byCodeUnit } from "../../plugin/shared/code-unit-order.ts";
import { isMapping } from "../../plugin/shared/config-layers.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import {
  attempt,
  Defect,
  type Failure,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { isoOf } from "../../plugin/shared/time.ts";
import { beyondJson, canonicalJson, digestOf, sha256 } from "./canonical.ts";
import type {
  CaseInput,
  CaseManifest,
  CaseSnapshot,
  Coverage,
  EvidenceRecord,
} from "./contract.ts";
import { COMMIT_ID, type History, openHistory } from "./history.ts";
import type { EvidenceReader } from "./readers.ts";
import { NAME, SCOPE, type TextRule } from "./responses.ts";
import {
  maskForRecord,
  policyDigest,
  type SanitizePolicy,
  sanitizeText,
  sanitizeValue,
} from "./sanitize.ts";

/** The most bytes of one reader's evidence. Over it the content is dropped whole: half a list reads like a list. */
const MOST_EVIDENCE = 256 * 1024;
const MOST_READERS = 32;
const MOST_GAP = 200;
/** Longer than any way to write an instant, its offset included. */
const MOST_INSTANT = 64;
/** The most time evidence collection for one case may take across all readers and Git commands. */
const COLLECTION_DEADLINE_MS = 5 * 60_000;

const COMMIT: TextRule = {
  fits: COMMIT_ID,
  rule: "is not a full lower-case commit identifier",
};
const REPOSITORY: TextRule = {
  fits: /^[A-Za-z0-9_-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/,
  rule: "is not a repository's owner/name",
};

/** The rule of every field that is one text. */
const TEXTS = {
  study: NAME,
  instance: NAME,
  case: NAME,
  repository: REPOSITORY,
  base: COMMIT,
  head: COMMIT,
  scope: SCOPE,
} satisfies Partial<Record<keyof CaseInput, TextRule>>;

const FIELDS: readonly unknown[] = [
  ...Object.keys(TEXTS),
  "observedAt",
  "required",
];

/** What is wrong with one text of a case; null when nothing is. Every arm reads it, so it is refused where evidence would be masked. */
function textFault(
  value: unknown,
  { fits, rule }: TextRule,
  policy: SanitizePolicy,
): string | null {
  if (typeof value !== "string" || !fits.test(value)) return rule;
  return sanitizeText(value, policy).text === value
    ? null
    : "holds a value, a credential shape or a character that may not leave";
}

/** The entries of a list; none for anything else. */
const entriesOf = (value: unknown): unknown[] =>
  Array.isArray(value) ? Array.from(value) : [];

/** What is wrong with the readers a case requires; null when they are distinct names. */
function requiredFault(value: unknown, policy: SanitizePolicy): string | null {
  const place = "$.required";
  const names = entriesOf(value);
  // With none, a case would be complete without any evidence.
  if (names.length === 0 || names.length > MOST_READERS)
    return `${place} is not a list of 1 to ${MOST_READERS} reader names`;
  for (const [i, name] of names.entries()) {
    const fault = textFault(name, NAME, policy);
    if (fault !== null) return `${place}[${i}] ${fault}`;
  }
  return new Set(names).size < names.length
    ? `${place} names one reader twice`
    : null;
}

/** The first field no case has, safe to name; null when there is none. A key that JSON would not write counts too. */
function unknownField(
  raw: Record<string, unknown>,
  policy: SanitizePolicy,
): string | null {
  const key = Reflect.ownKeys(raw).find((own) => !FIELDS.includes(own));
  return key === undefined
    ? null
    : JSON.stringify(sanitizeText(String(key), policy).text.slice(0, 64));
}

/** The first rule `raw` breaks, its observation time aside; null when it keeps them all. */
function caseFault(
  raw: Record<string, unknown>,
  policy: SanitizePolicy,
): string | null {
  const unknown = unknownField(raw, policy);
  if (unknown !== null) return `$ has a field no case has: ${unknown}`;
  for (const [field, rule] of Object.entries(TEXTS)) {
    const fault = textFault(raw[field], rule, policy);
    if (fault !== null) return `$.${field} ${fault}`;
  }
  return requiredFault(raw.required, policy);
}

/** The instant a text with a `Z` or an offset states, written as every manifest writes one; null when it states none. */
function instantOf(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MOST_INSTANT) return null;
  const read = attempt("no-instant", "", () =>
    isoOf(Temporal.Instant.from(value)),
  );
  return read.ok ? read.value : null;
}

/** The case `raw` states, as a copy nobody can change. */
function readCase(
  raw: unknown,
  policy: SanitizePolicy,
): Outcome<CaseInput, "invalid"> {
  if (!isMapping(raw)) return failed("invalid", "$ is not an object");
  const fault = caseFault(raw, policy);
  if (fault !== null) return failed("invalid", fault);
  const observedAt = instantOf(raw.observedAt);
  if (observedAt === null)
    return failed(
      "invalid",
      "$.observedAt is not an instant, such as 2026-01-02T03:04:05Z",
    );
  // Every one of these was found to be text.
  const text = (field: keyof typeof TEXTS) => String(raw[field]);
  return ok(
    Object.freeze({
      study: text("study"),
      instance: text("instance"),
      case: text("case"),
      repository: text("repository"),
      base: text("base"),
      head: text("head"),
      scope: text("scope"),
      observedAt,
      required: Object.freeze(
        entriesOf(raw.required).map(String).sort(byCodeUnit),
      ),
    }),
  );
}

/** What every reader of one case is asked with. */
interface Work {
  input: CaseInput;
  history: History;
  policy: SanitizePolicy;
  /** Ends evidence collection early on cancellation or the total deadline. */
  signal: AbortSignal;
  /** Aborts when the total collection deadline passes. */
  deadline: AbortSignal;
  deadlineMs: number;
}

/** What a reader answered: its facts as canonical JSON, null when there are none, and what it says is lacking. */
interface Answer {
  facts: string | null;
  gap: string | null;
}

const NOT_INSTALLED: Answer = { facts: null, gap: "reader not installed" };
const READER_FAILED: Answer = { facts: null, gap: "reader failed" };
const BEYOND_JSON: Answer = {
  facts: null,
  gap: "its facts nest too deep or hold a number JSON has no text for",
};

/** A reader's own words on what is lacking: on one line, sanitized and short. */
function gapText(gap: string, policy: SanitizePolicy): string {
  const clean = (text: string) => sanitizeText(text, policy).text.trim();
  const line = clean(gap.replace(/\s+/g, " "));
  // Cleaned again, since a cut can leave what reads as another value.
  return clean(line.slice(0, MOST_GAP)) || "no reason given";
}

/** Race `pending` against `stop`; a reader that stalls past `stop` is left behind without leaking a listener or an unhandled rejection. */
function raceStop<T>(
  pending: Promise<T>,
  stop: AbortSignal,
): Promise<{ stopped: true } | { stopped: false; value: T }> {
  if (stop.aborted) {
    pending.catch(() => undefined);
    return Promise.resolve({ stopped: true });
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      pending.catch(() => undefined);
      resolve({ stopped: true });
    };
    stop.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        stop.removeEventListener("abort", onAbort);
        resolve({ stopped: false, value });
      },
      (error) => {
        stop.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function stoppedFailure(
  repository: string,
  deadline: AbortSignal,
  deadlineMs: number,
): { ok: false; failure: Failure<"unreadable"> } {
  const what = deadline.aborted
    ? `evidence collection ran past ${deadlineMs} ms`
    : "evidence collection was cancelled";
  return failed("unreadable", `${repository}: ${what}`);
}

/** Ask one reader. It throws what the reader throws, and for an answer of no known form; `null` when collection stopped first. */
async function ask(
  reader: EvidenceReader,
  { input, history, policy, signal }: Work,
): Promise<Answer | null> {
  const pending = (async () => reader.read(history, input, signal))();
  const raced = await raceStop(pending, signal);
  if (raced.stopped) return null;
  const result = raced.value;
  if (result.coverage === "unavailable")
    return { facts: null, gap: gapText(result.gap, policy) };
  if (beyondJson(result.facts)) return BEYOND_JSON;
  const facts = canonicalJson(result.facts);
  if (result.coverage === "complete") return { facts, gap: null };
  if (result.coverage === "partial")
    return { facts, gap: gapText(result.gap, policy) };
  throw new Defect("a reader's coverage is complete, partial or unavailable");
}

/** Write to the debug log what `reader` threw, masked, since it can quote what was read. */
function logFailure(reader: EvidenceReader, error: unknown, work: Work): void {
  const thrown = error instanceof Error ? error.stack : undefined;
  const said = maskForRecord(
    thrown ?? "it threw something that is not an error",
    work.policy,
  );
  swallow(
    new JigError("reader-failed", said),
    `the ${reader.name} reader failed; its evidence is recorded as a gap`,
  );
}

/** The answer of `reader`, or that it failed; `null` when collection stopped. A defect, such as facts JSON cannot hold, is thrown on: no manifest may pass it off as a gap. */
async function answerOf(
  reader: EvidenceReader | undefined,
  work: Work,
): Promise<Answer | null> {
  if (reader === undefined) return NOT_INSTALLED;
  try {
    return await ask(reader, work);
  } catch (error) {
    if (error instanceof Defect) throw error;
    logFailure(reader, error, work);
    return READER_FAILED;
  }
}

/** What is kept of an answer. */
interface Kept {
  coverage: Coverage;
  content: string | null;
  gaps: string[];
}

/** An answer sanitized and within its bound, or the place of a value the policy names. */
function keep(
  { facts, gap }: Answer,
  policy: SanitizePolicy,
): Outcome<Kept, "exact-value"> {
  const gaps = gap === null ? [] : [gap];
  if (facts === null)
    return ok({ coverage: "unavailable", content: null, gaps });
  const truncated = ok<Kept>({
    coverage: "partial",
    content: null,
    gaps: [...gaps, "truncated"],
  });
  if (Buffer.byteLength(facts) > MOST_EVIDENCE) return truncated;
  const clean = sanitizeValue(JSON.parse(facts), policy);
  if (!clean.ok) return clean;
  const { value, masked, control } = clean.value;
  const content = canonicalJson(value);
  // A mark can be longer than what it stands for.
  if (Buffer.byteLength(content) > MOST_EVIDENCE) return truncated;
  if (masked > 0) gaps.push("redacted");
  if (control) gaps.push("control characters removed");
  const coverage = gaps.length === 0 ? "complete" : "partial";
  return ok({ coverage, content, gaps });
}

/** One piece of evidence: its record, and the content the record's digest names. */
interface Evidence {
  record: EvidenceRecord;
  content: string | null;
}

/** The evidence of the reader named `id`; a failure when git failed it, or with the place of a value the policy names. */
async function gather(
  id: string,
  readers: readonly EvidenceReader[],
  work: Work,
): Promise<Outcome<Evidence, "unreadable" | "unsafe-evidence">> {
  const reader = readers.find((one) => one.name === id);
  const answer = await answerOf(reader, work);
  if (answer === null || work.signal.aborted)
    return stoppedFailure(
      work.input.repository,
      work.deadline,
      work.deadlineMs,
    );
  const failure = work.history.gitFailure();
  if (failure !== null) return { ok: false, failure };
  const kept = keep(answer, work.policy);
  if (!kept.ok)
    return failed(
      "unsafe-evidence",
      `${id}: ${kept.failure.reason} holds a value the policy names`,
    );
  const { coverage, content, gaps } = kept.value;
  const { repository, head: revision, scope, observedAt } = work.input;
  const record: EvidenceRecord = {
    id,
    readerVersion: reader?.version ?? "none",
    repository,
    revision,
    scope,
    observedAt,
    digest: content === null ? null : sha256(content),
    bytes: Buffer.byteLength(content ?? ""),
    coverage,
    gap: gaps.length === 0 ? null : gaps.join("; "),
  };
  return ok({ record, content });
}

/** The evidence of every required reader, in name order, and the manifest over it. */
async function freeze(
  work: Work,
  readers: readonly EvidenceReader[],
): Promise<Outcome<CaseSnapshot, "unreadable" | "unsafe-evidence">> {
  const { required, ...about } = work.input;
  const evidence: EvidenceRecord[] = [];
  const contents = new Map<string, string>();
  for (const id of required) {
    if (work.signal.aborted)
      return stoppedFailure(
        work.input.repository,
        work.deadline,
        work.deadlineMs,
      );
    const got = await gather(id, readers, work);
    if (!got.ok) return got;
    const { record, content } = got.value;
    evidence.push(record);
    if (content !== null) contents.set(id, content);
  }
  const missing = evidence
    .filter((record) => record.coverage !== "complete")
    .map((record) => record.id);
  const manifest: CaseManifest = {
    version: 1,
    ...about,
    sanitizer: policyDigest(work.policy),
    evidence,
    status: missing.length === 0 ? "complete" : "incomplete",
    missing,
  };
  return ok({ manifest, digest: digestOf(manifest), contents });
}

/**
 * Freeze the case `raw` states from the repository whose git directory is
 * `source.gitDir`, which the host says is `source.repository`'s: a case that
 * names another repository is refused, since its label decides which
 * provider policy its evidence may leave under. Only the readers the case requires run, one after another
 * in name order. A reader that is not installed, that fails or that lacks
 * something makes the snapshot incomplete; it is no failure. Git failing is
 * one, `unreadable`, whatever the reader made of it.
 */
export async function buildSnapshot(
  raw: unknown,
  source: { gitDir: string; repository: string },
  readers: readonly EvidenceReader[],
  policy: SanitizePolicy,
  signal?: AbortSignal,
  deadlineMs: number = COLLECTION_DEADLINE_MS,
): Promise<
  Outcome<CaseSnapshot, "invalid" | "unreadable" | "unsafe-evidence">
> {
  const input = readCase(raw, policy);
  if (!input.ok) return input;
  const names = readers.map((reader) => reader.name);
  const twice = names.find((name, i) => names.indexOf(name) < i);
  if (twice !== undefined)
    return failed("invalid", `two readers are named ${twice}`);
  const { repository, base, head } = input.value;
  if (repository !== source.repository)
    return failed("invalid", "$.repository is not the source's repository");
  if (signal?.aborted)
    return failed(
      "unreadable",
      `${repository}: evidence collection was cancelled`,
    );
  const { gitDir } = source;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), Math.max(1, deadlineMs));
  const stop =
    signal === undefined
      ? deadline.signal
      : AbortSignal.any([deadline.signal, signal]);
  try {
    const history = await openHistory({
      gitDir,
      repository,
      base,
      head,
      signal: stop,
    });
    if (!history.ok) {
      return stop.aborted
        ? stoppedFailure(repository, deadline.signal, deadlineMs)
        : history;
    }
    const work: Work = {
      input: input.value,
      history: history.value,
      policy,
      signal: stop,
      deadline: deadline.signal,
      deadlineMs,
    };
    try {
      return await freeze(work, readers);
    } finally {
      history.value.close();
    }
  } finally {
    clearTimeout(timer);
  }
}
