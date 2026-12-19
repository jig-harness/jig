// Scope: what a hub log record may carry and how a call site's input becomes one
// (design/hub-observability.md, "From a typed event to an operator"). A record is built
// fresh from an event name, validated trace and span identifiers, a level and typed
// fields. A request, a configuration, an error or any other object is never spread
// into it, and free text is never kept.
import { safeToken, scrub } from "./redact.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

/** A field value: a finite number, a flag or a bounded token. Anything else is dropped. */
export type LogField = string | number | boolean;

export interface LogInput {
  readonly level: LogLevel;
  /** A lowercase dotted or hyphenated name from the call site's own set, such as `hub.lease.renewed`. */
  readonly event: string;
  /** The request's trace identifier: 32 lowercase hexadecimal digits, not all zero. */
  readonly traceId?: string;
  /** The serving span: 16 lowercase hexadecimal digits, not all zero. */
  readonly spanId?: string;
  readonly fields?: Readonly<Record<string, LogField>>;
}

/** The projected record: the only shape any writer receives. */
export interface LogEntry {
  readonly atMs: number;
  readonly level: LogLevel;
  readonly event: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly fields: Readonly<Record<string, LogField>>;
}

export interface Projection {
  readonly entry: LogEntry | null;
  /** Fields left out because their name or value could carry private data or prose. */
  readonly droppedFields: number;
}

const MAX_FIELDS = 16;
const EVENT = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
const FIELD_NAME = /^[a-z][A-Za-z0-9]{0,39}$/;

/**
 * Names that say a field holds a secret, free text or private location. Matched
 * anywhere in the lowercased name, so `csrfValue` and `userPrompt` are dropped.
 */
const DENIED_NAME =
  /token|secret|password|passwd|cookie|csrf|xsrf|credential|auth|bearer|nonce|signature|apikey|signing|privatekey|prompt|diff|patch|comment|body|header|text|message|reason|cause|stack|path|url|cwd|env|argv|args|title|content|session|^(?:key|pw|sig)$/;

function validId(
  value: string | undefined,
  pattern: RegExp,
): string | undefined {
  if (value === undefined || !pattern.test(value)) return undefined;
  return /^0+$/.test(value) ? undefined : value;
}

function projectField(name: string, value: unknown): LogField | undefined {
  if (!FIELD_NAME.test(name) || DENIED_NAME.test(name.toLowerCase()))
    return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  return safeToken(value) ?? undefined;
}

/**
 * Project one call site's input to a record, or none when the event name is not a
 * valid token. Invalid identifiers are omitted, never repaired or echoed.
 */
export function projectLogRecord(input: LogInput, atMs: number): Projection {
  if (!EVENT.test(input.event) || input.event.length > 64)
    return { entry: null, droppedFields: 0 };
  const event = scrub(input.event);
  if (event !== input.event) return { entry: null, droppedFields: 0 };

  const fields: Record<string, LogField> = {};
  let droppedFields = 0;
  for (const [name, value] of Object.entries(input.fields ?? {})) {
    const kept =
      Object.keys(fields).length < MAX_FIELDS
        ? projectField(name, value)
        : undefined;
    if (kept === undefined) droppedFields += 1;
    else fields[name] = kept;
  }
  const traceId = validId(input.traceId, TRACE_ID);
  const spanId = validId(input.spanId, SPAN_ID);
  return {
    entry: {
      atMs: Number.isSafeInteger(atMs) ? atMs : 0,
      level: input.level,
      event,
      ...(traceId === undefined ? {} : { traceId }),
      ...(spanId === undefined ? {} : { spanId }),
      fields,
    },
    droppedFields,
  };
}

/** The one-line JSON form a writer emits; its UTF-8 length is the entry's encoded size. */
export function encodeEntry(entry: LogEntry): string {
  return JSON.stringify({
    atMs: entry.atMs,
    level: entry.level,
    event: entry.event,
    ...(entry.traceId === undefined ? {} : { traceId: entry.traceId }),
    ...(entry.spanId === undefined ? {} : { spanId: entry.spanId }),
    fields: entry.fields,
  });
}

/** The constant line written when the logging library itself reports a problem. */
export const LOGGING_FAILED_LINE = '{"event":"logging-failed"}';
