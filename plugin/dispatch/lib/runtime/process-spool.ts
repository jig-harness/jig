/** A run's private files are in dispatcher state, outside branch control. */
import {
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  type CredentialScan,
  scanCredentials,
} from "../../../shared/credential-grammar.ts";
import {
  exactSecretReserve,
  maskCredentials,
} from "../../../shared/credentials.ts";
import { TRUNCATED_LINE } from "../../../shared/machine-file/sink-markers.ts";
import { attempt } from "../../../shared/outcome.ts";
import { stateRoot } from "../../receipts.ts";
import {
  diagnostic,
  diagnosticRanges,
  omitValues,
  redactDiagnostic,
} from "./process-diagnostic.ts";

export function processRunDirectory(id: string): string {
  return join(stateRoot(), "runs", id);
}

/** Create the private directory a service manager must open before its wrapper runs. */
export function ensureProcessRunDirectory(id: string): string {
  const dir = processRunDirectory(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const OUTPUT_LIMIT = 4 * 1024 * 1024;
const FLUSH_INTERVAL_MS = 250;
// Keep enough context to recognise credentials which straddle an arbitrary
// pipe-read boundary.  The mask recognises both named values and unstructured
// tokens, so its look-behind must be retained as well as the possible value.
const REDACTION_TAIL_BYTES = 32 * 1024;
// A line longer than this is not held for redaction: it is dropped up to its
// newline, so pending state and the work per chunk stay bounded.
const REDACTION_PENDING_LIMIT = 2 * REDACTION_TAIL_BYTES;

/**
 * The line breaks a cut may end at: outside every credential span the
 * grammar finds (and the extent an ambiguous one holds), and before any
 * credential text that later output could still extend. Text either side of
 * such a break masks the same apart as together.
 */
function safeBreaks(
  text: string,
  resume?: Pick<NonNullable<CredentialScan["open"]>, "bracketDepth">,
): number[] {
  const { spans, open } = scanCredentials(text, resume);
  const stop = open?.start ?? text.length;
  const ends = spans.map((span) => Math.max(span.end, span.hold));
  const breaks: number[] = [];
  let n = 0;
  for (
    let i = text.indexOf("\n");
    i >= 0 && i < stop;
    i = text.indexOf("\n", i + 1)
  ) {
    while (n < spans.length && (ends[n] as number) <= i) n++;
    if (n === spans.length || (spans[n] as { start: number }).start > i)
      breaks.push(i);
  }
  return breaks;
}

/** What scanning dropped text leaves open, including any compact continuation state. */
function standIn(
  text: string,
  resume?: Pick<NonNullable<CredentialScan["open"]>, "bracketDepth">,
): CredentialScan["open"] {
  return scanCredentials(text, resume).open;
}

/**
 * Return the part that is safe to redact and write now: everything up to the
 * last safe line break before the fixed look-behind window.
 */
function redactionBoundary(text: string): number {
  const limit = text.length - REDACTION_TAIL_BYTES - 1;
  const found = safeBreaks(text).findLast((i) => i <= limit);
  return found === undefined ? 0 : found + 1;
}

/** Redact a stream chunk by chunk, holding back what may still straddle one. */
export function createRedactor(): (chunk: Buffer, final?: boolean) => Buffer {
  let redactionTail = "";
  // Dropped text whose credential may still be open, as its stand-in.
  let dropping: CredentialScan["open"] = null;
  const decoder = new TextDecoder();
  return (chunk, final = false) => {
    let text = decoder.decode(chunk, { stream: !final });
    if (final) text += decoder.decode();
    if (dropping !== null) {
      // Keep scanning from the dropped text's state until a line break that
      // ends every value it left open, and resume there.
      const joined = dropping.resume + text;
      const resume = safeBreaks(joined, dropping)[0];
      if (resume === undefined) {
        dropping = standIn(joined, dropping);
        return Buffer.alloc(0);
      }
      text = joined.slice(resume);
      dropping = null;
    }
    redactionTail += text;
    if (!final && Buffer.byteLength(redactionTail) <= REDACTION_TAIL_BYTES)
      return Buffer.alloc(0);
    const boundary = final
      ? redactionTail.length
      : redactionBoundary(redactionTail);
    if (boundary === 0) {
      if (redactionTail.length <= REDACTION_PENDING_LIMIT)
        return Buffer.alloc(0);
      // No cut is provably safe. Drop the oversized text up to the first safe
      // line break and keep what follows it; when there is none yet, keep the
      // dropped text's open state so no value survives apart from its key.
      const resume = safeBreaks(redactionTail)[0];
      if (resume === undefined) {
        dropping = standIn(redactionTail);
        redactionTail = "";
      } else {
        redactionTail = redactionTail.slice(resume);
      }
      return Buffer.from(TRUNCATED_LINE);
    }
    const ready = redactionTail.slice(0, boundary);
    redactionTail = redactionTail.slice(boundary);
    return Buffer.from(maskCredentials(ready, "[redacted]"));
  };
}

/** Mask exact environment values before a bounded diagnostic tail is retained. */
function createOmissionRedactor(
  omit: readonly string[],
): (chunk: string, final?: boolean) => string {
  const values = [...new Set(omit.filter((value) => value.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  const reserve = Math.max(0, ...values.map((value) => value.length));
  let pending = "";
  const mask = (text: string) => omitValues(text, values);
  return (chunk, final = false) => {
    pending += chunk;
    let boundary = final ? pending.length : pending.length - reserve;
    if (boundary <= 0) return "";
    // A complete omission may straddle the provisional boundary. Keep its
    // prefix with the next chunk, rather than emitting a secret suffix.
    for (;;) {
      let adjusted = boundary;
      for (const value of values) {
        let start = pending.indexOf(
          value,
          Math.max(0, boundary - value.length + 1),
        );
        while (start >= 0 && start < boundary) {
          if (start + value.length > boundary)
            adjusted = Math.min(adjusted, start);
          start = pending.indexOf(value, start + 1);
        }
      }
      if (adjusted === boundary) break;
      boundary = adjusted;
    }
    const ready = pending.slice(0, boundary);
    pending = pending.slice(boundary);
    return mask(ready);
  };
}

/**
 * The last cut of `text` that redacts the same apart as together: a safe
 * line break at least `reserve` characters before the end, inside no range a
 * diagnostic must not carry. A value no longer than `reserve` that starts
 * before such a cut ends inside `text`, so its whole range is seen.
 */
function diagnosticBoundary(
  text: string,
  omit: readonly string[],
  reserve: number,
): number {
  const limit = text.length - reserve;
  if (limit <= 0) return 0;
  const ranges = diagnosticRanges(text, omit);
  const found = safeBreaks(text).findLast(
    (i) =>
      i < limit &&
      !ranges.some(({ start, end }) => start < i + 1 && i + 1 < end),
  );
  return found === undefined ? 0 : found + 1;
}

/**
 * Redact credentials, exact secrets and exact omissions while a child's
 * error output streams, before any captured part or tail can retain one.
 * Every range is found in the original text, so no replacement hides
 * another's match. Held text stays bounded: a line that grows past the
 * limit with no safe cut is dropped, with the rest of the stream after it,
 * because nothing after it can be shown to start outside a value.
 */
export function createDiagnosticRedactor(
  omit: readonly string[],
): (chunk: string, final?: boolean) => string {
  const values = [...new Set(omit.filter((value) => value.length > 0))];
  const reserve = Math.max(
    REDACTION_TAIL_BYTES,
    exactSecretReserve(),
    ...values.map((value) => value.length),
  );
  // A cut is tried once a reserve's worth can follow it, so each scan
  // releases at least that much and the work per character stays bounded.
  const cutFrom = 2 * reserve;
  const pendingLimit = 4 * reserve;
  let pending = "";
  let dropped = false;
  return (chunk, final = false) => {
    if (dropped) return "";
    pending += chunk;
    if (!final && pending.length < cutFrom) return "";
    const boundary = final
      ? pending.length
      : diagnosticBoundary(pending, values, reserve);
    if (boundary === 0) {
      if (pending.length <= pendingLimit) return "";
      pending = "";
      dropped = true;
      return TRUNCATED_LINE;
    }
    const ready = pending.slice(0, boundary);
    pending = pending.slice(boundary);
    return redactDiagnostic(ready, values);
  };
}

/** Keep the tail in memory and bound the file even while a large chunk arrives. */
export function openSpool(
  id: string,
  reportError: (error: unknown) => void,
): {
  write(chunk: Buffer): void;
  close(): void;
} {
  const fd = openOutput(id, "w");
  let chunks: Buffer[] = [];
  let size = 0;
  let pending: ReturnType<typeof setTimeout> | undefined;
  const redact = createRedactor();
  const flush = () => {
    const bytes = Buffer.concat(chunks, size);
    writeSync(fd, bytes, 0, bytes.length, 0);
  };
  // Once the log is full, moving its tail costs a whole-file write. At
  // most one flush per interval keeps a verbose pass from blocking its
  // wrapper on a rewrite for every chunk. Close always writes the final tail.
  const flushSoon = () => {
    if (pending !== undefined) return;
    pending = setTimeout(() => {
      pending = undefined;
      try {
        flush();
      } catch (error) {
        reportError(error);
      }
    }, FLUSH_INTERVAL_MS);
  };
  return {
    write(raw) {
      const chunk = redact(raw);
      if (chunk.length === 0) return;
      if (chunk.length >= OUTPUT_LIMIT) {
        chunks = [chunk.subarray(chunk.length - OUTPUT_LIMIT)];
        size = OUTPUT_LIMIT;
        flushSoon();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
      if (size <= OUTPUT_LIMIT) {
        writeSync(fd, chunk, 0, chunk.length, size - chunk.length);
        return;
      }
      while (size - (chunks[0]?.length ?? 0) >= OUTPUT_LIMIT) {
        size -= (chunks.shift() as Buffer).length;
      }
      const first = chunks[0];
      if (first !== undefined) chunks[0] = first.subarray(size - OUTPUT_LIMIT);
      size = OUTPUT_LIMIT;
      flushSoon();
    },
    close() {
      try {
        const tail = redact(Buffer.alloc(0), true);
        if (tail.length > 0) {
          chunks.push(tail);
          size += tail.length;
          if (size > OUTPUT_LIMIT) {
            while (size - (chunks[0]?.length ?? 0) >= OUTPUT_LIMIT)
              size -= (chunks.shift() as Buffer).length;
            const first = chunks[0];
            if (first !== undefined)
              chunks[0] = first.subarray(size - OUTPUT_LIMIT);
            size = OUTPUT_LIMIT;
            flush();
          } else if (pending === undefined) {
            writeSync(fd, tail, 0, tail.length, size - tail.length);
          }
        }
        if (pending !== undefined) {
          clearTimeout(pending);
          flush();
        }
      } finally {
        closeSync(fd);
      }
    },
  };
}

/** Retain bootstrap errors without keeping the tick's descriptors open. */
export function openProcessStartupLog(id: string): number {
  return openOutput(id, "a");
}

/**
 * The bounded, redacted tail a wrapper wrote before it accepted its launch
 * request.  Systemd writes this file itself, so redact its whole stream before
 * retaining the tail: slicing raw bytes first could leave a secret's suffix
 * outside the exact-value omission range.
 */
export function readProcessStartupLog(
  id: string,
  omit: readonly string[] = [],
): string {
  const read = attempt(
    "startup-log-unreadable",
    "the process startup log",
    () => {
      const fd = openSync(join(processRunDirectory(id), "output.log"), "r");
      try {
        const redact = createRedactor();
        const omitValues = createOmissionRedactor(omit);
        const buffer = Buffer.alloc(64 * 1024);
        let tail = Buffer.alloc(0);
        for (;;) {
          const bytes = readSync(fd, buffer, 0, buffer.length, null);
          if (bytes === 0) break;
          const safe = omitValues(
            redact(buffer.subarray(0, bytes)).toString("utf8"),
          );
          if (safe !== "")
            tail = Buffer.concat([tail, Buffer.from(safe)]).subarray(-4096);
        }
        const final = omitValues(
          redact(Buffer.alloc(0), true).toString("utf8"),
          true,
        );
        if (final !== "")
          tail = Buffer.concat([tail, Buffer.from(final)]).subarray(-4096);
        return diagnostic(tail.toString("utf8"));
      } finally {
        closeSync(fd);
      }
    },
  );
  return read.ok ? read.value : "";
}

function openOutput(id: string, flags: "w" | "a"): number {
  const dir = ensureProcessRunDirectory(id);
  return openSync(join(dir, "output.log"), flags, 0o600);
}

export function removeProcessSpool(id: string): void {
  rmSync(join(processRunDirectory(id), "output.log"), { force: true });
}
