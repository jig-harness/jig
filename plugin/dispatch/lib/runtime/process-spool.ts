/** A run's private files are in dispatcher state, outside branch control. */
import { closeSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  type CredentialScan,
  scanCredentials,
} from "../../../shared/credential-grammar.ts";
import { maskCredentials } from "../../../shared/credentials.ts";
import { stateRoot } from "../../receipts.ts";

export function processRunDirectory(id: string): string {
  return join(stateRoot(), "runs", id);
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
export const TRUNCATED_LINE = "[redacted: oversized line dropped]";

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
  return (chunk, final = false) => {
    let text = chunk.toString("utf8");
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

function openOutput(id: string, flags: "w" | "a"): number {
  const dir = processRunDirectory(id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return openSync(join(dir, "output.log"), flags, 0o600);
}

export function removeProcessSpool(id: string): void {
  rmSync(join(processRunDirectory(id), "output.log"), { force: true });
}
