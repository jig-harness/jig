/**
 * The last `Question:` line of a pass's output, the only part of it that is
 * kept. A multi-byte character can be split across chunks; the decoder holds
 * its first bytes until the rest arrive. A line is held to `EVENT_CHARS`: an
 * OpenCode text event longer than that is read from the part of its text
 * the held opening carries.
 */
import { StringDecoder } from "node:string_decoder";
import { redactExact } from "../../shared/credentials.ts";
import { swallow } from "../../shared/errors.ts";

/** Enough for a complete OpenCode event without retaining an unbounded line. */
const EVENT_CHARS = 64 * 1024;

export class QuestionTail {
  private readonly decoder = new StringDecoder("utf8");
  private line = "";
  /** Whether the line being read was longer than `EVENT_CHARS`. */
  private cut = false;
  private last = "";

  private readonly prefix: string;
  private readonly chars: number;
  private readonly secrets: readonly string[];

  constructor(prefix: string, chars: number, secrets: readonly string[] = []) {
    this.prefix = prefix;
    this.chars = chars;
    this.secrets = secrets;
  }

  /** The last question seen, or the empty string. */
  get question(): string {
    return this.last;
  }

  write(chunk: Buffer): void {
    this.take(this.decoder.write(chunk));
  }

  /** Flush the decoder and close the last line. */
  end(): void {
    this.take(this.decoder.end());
    this.endLine();
  }

  private take(text: string): void {
    text.split("\n").forEach((part, i) => {
      if (i > 0) this.endLine();
      const room = EVENT_CHARS - this.line.length;
      if (part.length > room) this.cut = true;
      if (room > 0) this.line += part.slice(0, room);
    });
  }

  private endLine(): void {
    const text = this.line.trim();
    const decoded = this.cut ? openCodeTextOpening(text) : openCodeText(text);
    for (const question of (decoded ?? text).split("\n")) {
      const trimmed = redactExact(question.trim(), "<redacted>", this.secrets);
      if (trimmed.startsWith(this.prefix) && trimmed !== this.prefix)
        this.last = trimmed.slice(0, this.prefix.length + this.chars);
    }
    this.line = "";
    this.cut = false;
  }
}

const ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/**
 * The complete lines of a text event's text that `opening`, the first
 * characters of an event too long to hold, carries; `null` when the opening
 * is not a text event's or names no text. The line the cut falls in is left
 * out, so a question or a secret cut short is never read as whole.
 */
function openCodeTextOpening(opening: string): string | null {
  const parsed = openingTextFields(opening);
  if (parsed?.type !== "text") return null;
  const text = parsed.partText ?? parsed.text;
  return text === undefined
    ? null
    : text.slice(0, Math.max(0, text.lastIndexOf("\n")));
}

/** Read the top-level fields that OpenCode permits without confusing nested metadata for event data. */
function openingTextFields(
  source: string,
): { type?: string; text?: string; partText?: string } | null {
  let at = skipSpace(source, 0);
  if (source.charAt(at++) !== "{") return null;
  const fields: { type?: string; text?: string; partText?: string } = {};
  const object = readOpeningObject(source, at, (key, valueAt) => {
    if (key === "type" || key === "text") {
      const value = readJsonString(source, valueAt);
      if (value === null) return null;
      if (key === "type") fields.type = value.value;
      else fields.text = value.value;
      return value.at;
    }
    if (key === "part" && source.charAt(valueAt) === "{") {
      const part = openingPartText(source, valueAt);
      if (part === null) return null;
      if (part.text !== undefined) fields.partText = part.text;
      return part.at;
    }
    return skipJsonValue(source, valueAt);
  });
  return object === null ? null : fields;
}

function openingPartText(
  source: string,
  at: number,
): { at: number; text: string | undefined } | null {
  let text: string | undefined;
  const end = readOpeningObject(source, at + 1, (key, valueAt) => {
    if (key !== "text") return skipJsonValue(source, valueAt);
    const value = readJsonString(source, valueAt);
    if (value === null) return null;
    text = value.value;
    return value.at;
  });
  return end === null ? null : { at: end, text };
}

function readOpeningObject(
  source: string,
  at: number,
  readValue: (key: string, valueAt: number) => number | null,
): number | null {
  while (at < source.length) {
    const field = openingObjectField(source, at);
    if (field === null) return null;
    if (field.end) return field.at;
    const valueEnd = readValue(field.key, field.valueAt);
    if (valueEnd === null) return null;
    const next = afterOpeningObjectField(source, valueEnd);
    if (next === null) return null;
    at = next;
    if (at >= source.length) return at;
  }
  return null;
}

function openingObjectField(
  source: string,
  at: number,
):
  | { at: number; end: true }
  | { key: string; valueAt: number; end: false }
  | null {
  at = skipSpace(source, at);
  if (source.charAt(at) === "}") return { at: at + 1, end: true };
  const key = readJsonString(source, at);
  if (key === null) return null;
  at = skipSpace(source, key.at);
  if (source.charAt(at++) !== ":") return null;
  return { key: key.value, valueAt: skipSpace(source, at), end: false };
}

function afterOpeningObjectField(source: string, at: number): number | null {
  at = skipSpace(source, at);
  if (at >= source.length) return at;
  if (source.charAt(at) === ",") return at + 1;
  return source.charAt(at) === "}" ? at : null;
}

function readJsonString(
  source: string,
  at: number,
): { value: string; at: number } | null {
  if (source.charAt(at++) !== '"') return null;
  let value = "";
  while (at < source.length) {
    const char = source.charAt(at++);
    if (char === '"') return { value, at };
    if (char !== "\\") {
      value += char;
      continue;
    }
    const marker = source.charAt(at++);
    if (marker === "u") {
      const hex = source.slice(at, at + 4);
      if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return null;
      value += String.fromCharCode(Number.parseInt(hex, 16));
      at += 4;
    } else {
      const decoded = ESCAPES[marker];
      if (decoded === undefined) return null;
      value += decoded;
    }
  }
  return { value, at };
}

function skipJsonValue(source: string, at: number): number {
  const start = source.charAt(at);
  if (start === '"') return readJsonString(source, at)?.at ?? source.length;
  if (start !== "{" && start !== "[") return skipJsonPrimitive(source, at);
  return skipJsonComposite(source, at, start, start === "{" ? "}" : "]");
}

function skipJsonPrimitive(source: string, at: number): number {
  while (at < source.length && !",}]".includes(source.charAt(at))) at++;
  return at;
}

function skipJsonComposite(
  source: string,
  at: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  while (at < source.length) {
    const char = source.charAt(at);
    if (char === '"') {
      at = readJsonString(source, at)?.at ?? source.length;
      continue;
    }
    if (char === open) depth++;
    if (char === close && --depth === 0) return at + 1;
    at++;
  }
  return at;
}

function skipSpace(source: string, at: number): number {
  while (/\s/.test(source.charAt(at))) at++;
  return at;
}

/** The text carried by one OpenCode JSON event, if this is a text event. */
function openCodeText(line: string): string | null {
  if (!line.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!mapping(parsed)) return null;
    const event = parsed;
    if (event.type !== "text") return null;
    if (typeof event.text === "string") return event.text;
    const part = event.part;
    return typeof part === "object" &&
      part !== null &&
      typeof (part as Record<string, unknown>).text === "string"
      ? ((part as Record<string, unknown>).text as string)
      : null;
  } catch (error) {
    swallow(error, "an OpenCode text event did not parse");
    return null;
  }
}

function mapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
