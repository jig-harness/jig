// Scope: what a hub log record may carry and how a call site's input becomes one
// (design/hub-observability.md, "From a typed event to an operator"). A record is built
// fresh from a declared event, that event's allowed fields, validated trace and span
// identifiers and a level. Each event declares its fields and each field's kind (a
// flag, a finite value, a bounded identifier, a closed code set or a label domain),
// so an arbitrary field map can never be spread into a record and free text is
// never kept. A field the event does not allow or whose value is outside its kind
// is dropped and counted, never repaired or echoed.
import { safeIdentifier, scrub } from "./redact.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

/** A field value: a finite number, a flag or a bounded token. Anything else is dropped. */
export type LogField = string | number | boolean;

/** What one declared field may hold for one event. */
export type LogFieldSpec =
  /** A boolean flag. */
  | "flag"
  /** A finite number. */
  | "finite"
  /** A bounded identifier token that carries no secret shape and no prose. */
  | "identifier"
  /** A pull's work ID, which can be longer than a general identifier. */
  | "pull-id"
  /** The work ID of an issue or a pull, whose tracker and item can be UUIDs. */
  | "work-id"
  /** One of the event's closed code set. */
  | { readonly codes: readonly string[] }
  /** One of the event's closed label domain. */
  | { readonly labels: readonly string[] };

/** One event's allowed fields: any field name absent here is dropped. */
export type LogEventSchema = Readonly<Record<string, LogFieldSpec>>;

/** The closed set of events a caller may emit, each with its allowed fields. */
export type LogEventRegistry = Readonly<Record<string, LogEventSchema>>;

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
const LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];
const EVENT = /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;
const FIELD_NAME = /^[a-z][A-Za-z0-9]{0,39}$/;
const WORK_ID =
  /^(?:issue|pull):[A-Za-z0-9._-]+:[A-Za-z0-9._-]+:[A-Za-z0-9._-]+$/;
const PULL_ID = /^pull:[A-Za-z0-9._-]+:[A-Za-z0-9._-]+:[1-9][0-9]{0,14}$/;

/**
 * Names that say a field holds a secret, free text or private location. Matched
 * anywhere in the lowercased name, so `csrfValue` and `userPrompt` are dropped.
 */
const DENIED_NAME =
  /token|secret|password|passwd|passphrase|passcode|cookie|csrf|xsrf|credential|auth|bearer|nonce|signature|apikey|accesskey|clientkey|encryptionkey|masterkey|sshkey|signing|privatekey|keychain|keystore|jwt|hmac|prompt|diff|patch|comment|body|header|text|message|reason|cause|stack|path|url|cwd|env|argv|args|title|content|session|^key$/;

/**
 * Short secret names matched by camelCase word segment, so `userPass`, `userPin`,
 * `otpCode` and `userPwd` are dropped while `passed`, `pinned` and `signal` stay.
 */
const DENIED_WORD = new Set([
  "pw",
  "pwd",
  "sig",
  "pass",
  "pin",
  "otp",
  "totp",
  "hotp",
]);

function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(" ")
    .map((word) => word.replace(/\d+$/, ""));
}

function isDeniedFieldName(name: string): boolean {
  if (DENIED_NAME.test(name.toLowerCase())) return true;
  return nameWords(name).some((word) => DENIED_WORD.has(word));
}

function validId(
  value: string | undefined,
  pattern: RegExp,
): string | undefined {
  if (value === undefined || !pattern.test(value)) return undefined;
  return /^0+$/.test(value) ? undefined : value;
}

function scalarField(
  spec: "flag" | "finite" | "identifier",
  value: unknown,
): LogField | undefined {
  if (spec === "flag") return typeof value === "boolean" ? value : undefined;
  if (spec === "finite")
    return typeof value === "number" && Number.isFinite(value)
      ? value
      : undefined;
  return typeof value === "string"
    ? (safeIdentifier(value) ?? undefined)
    : undefined;
}

/** A longer identifier of a closed form, which the scrubber leaves whole. */
const formed = (
  value: unknown,
  form: RegExp,
  limit: number,
): LogField | undefined =>
  typeof value === "string" &&
  value.length <= limit &&
  form.test(value) &&
  scrub(value) === value
    ? value
    : undefined;

function closedValue(
  allowed: readonly string[],
  value: unknown,
): LogField | undefined {
  if (typeof value !== "string") return undefined;
  // A declared code or label is still a token the scrubber leaves whole, and
  // every declared entry is validated too, so a schema mistake cannot emit
  // credentials or prose.
  if (safeIdentifier(value) !== value) return undefined;
  if (!allowed.every((entry) => safeIdentifier(entry) === entry))
    return undefined;
  return allowed.includes(value) ? value : undefined;
}

function allowedValue(
  spec: LogFieldSpec,
  value: unknown,
): LogField | undefined {
  if (spec === "pull-id") return formed(value, PULL_ID, 128);
  if (spec === "work-id") return formed(value, WORK_ID, 192);
  if (typeof spec === "string") return scalarField(spec, value);
  return closedValue("codes" in spec ? spec.codes : spec.labels, value);
}

function projectField(
  name: string,
  spec: LogFieldSpec,
  value: unknown,
): LogField | undefined {
  if (!FIELD_NAME.test(name) || isDeniedFieldName(name)) return undefined;
  return allowedValue(spec, value);
}

type DeclaredEvent = {
  readonly event: string;
  readonly schema: LogEventSchema;
};

function validLevel(value: unknown): LogLevel | null {
  return typeof value === "string" &&
    (LEVELS as readonly string[]).includes(value)
    ? (value as LogLevel)
    : null;
}

function declaredEvent(
  input: unknown,
  events: LogEventRegistry,
): DeclaredEvent | null {
  if (typeof input !== "string") return null;
  if (!EVENT.test(input) || input.length > 64) return null;
  if (scrub(input) !== input) return null;
  if (!Object.hasOwn(events, input)) return null;
  const schema = events[input];
  return schema === undefined ? null : { event: input, schema };
}

function projectFields(
  schema: LogEventSchema,
  fields: Readonly<Record<string, LogField>> | undefined,
): { fields: Record<string, LogField>; droppedFields: number } {
  const kept: Record<string, LogField> = {};
  let droppedFields = 0;
  for (const [name, value] of Object.entries(fields ?? {})) {
    const spec = Object.hasOwn(schema, name) ? schema[name] : undefined;
    const field =
      Object.keys(kept).length < MAX_FIELDS && spec !== undefined
        ? projectField(name, spec, value)
        : undefined;
    if (field === undefined) droppedFields += 1;
    else kept[name] = field;
  }
  return { fields: kept, droppedFields };
}

/**
 * Project one call site's input to a record, or none when the event name is not a
 * declared event's valid token. Invalid identifiers are omitted, never repaired
 * or echoed; fields the event does not allow are dropped and counted.
 */
export function projectLogRecord(
  input: LogInput,
  atMs: number,
  events: LogEventRegistry,
): Projection {
  const level = validLevel(input.level);
  const declared = declaredEvent(input.event, events);
  if (level === null || declared === null)
    return { entry: null, droppedFields: 0 };
  const { fields, droppedFields } = projectFields(
    declared.schema,
    input.fields,
  );
  const traceId = validId(input.traceId, TRACE_ID);
  const spanId = validId(input.spanId, SPAN_ID);
  return {
    entry: {
      atMs: Number.isSafeInteger(atMs) ? atMs : 0,
      level,
      event: declared.event,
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
