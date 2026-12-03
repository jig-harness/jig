/**
 * The last `Question:` line of a pass's output, the only part of it that is
 * kept. A multi-byte character can be split across chunks; the decoder holds
 * its first bytes until the rest arrive.
 */
import { StringDecoder } from "node:string_decoder";
import { redactExact } from "../../shared/credentials.ts";
import { swallow } from "../../shared/errors.ts";

/** Enough for a complete OpenCode event without retaining an unbounded line. */
const EVENT_CHARS = 64 * 1024;

export class QuestionTail {
  private readonly decoder = new StringDecoder("utf8");
  private line = "";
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
      if (room > 0) this.line += part.slice(0, room);
    });
  }

  private endLine(): void {
    const text = this.line.trim();
    const decoded = openCodeText(text);
    for (const question of (decoded ?? text).split("\n")) {
      const trimmed = redactExact(question.trim(), "<redacted>", this.secrets);
      if (trimmed.startsWith(this.prefix) && trimmed !== this.prefix)
        this.last = trimmed.slice(0, this.prefix.length + this.chars);
    }
    this.line = "";
  }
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
