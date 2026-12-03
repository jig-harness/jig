/**
 * A stage's output with its exact secrets replaced as it streams, before
 * any of it reaches the terminal, the output spool or a retained part (the
 * head, the tails, the question).
 *
 * A pipe hands output over in chunks cut anywhere, so a secret can arrive
 * split across two of them. The redactor holds back the longest end of what
 * it has seen that could still begin a secret, and lets text go only once
 * no secret can continue into it: what it emits never holds a secret, and
 * never holds a secret's first part whose rest is still to come. Every
 * retained part is cut from that emitted text, so a retention boundary
 * cannot leave part of a secret behind. What it holds back is at most one
 * character short of the longest secret, and it is let go when the stream
 * ends.
 */
import { StringDecoder } from "node:string_decoder";
import { redactExact } from "../../shared/credentials.ts";

/** The text that replaces a secret in a stage's output. */
const STREAM_MARK = "<redacted>";

/** How long an end of `text` is that begins one of `secrets` (a proper beginning: a whole secret is replaced, never held). */
function heldLength(text: string, secrets: readonly string[]): number {
  const completeEnds = completeEndsBefore(text, secrets);
  let longest = 0;
  for (const secret of secrets) {
    const first = secret.charCodeAt(0);
    const from = Math.max(0, text.length - secret.length + 1);
    for (let i = from; i < text.length - longest; i++)
      if (
        text.charCodeAt(i) === first &&
        text.length - i < secret.length &&
        secret.startsWith(text.slice(i)) &&
        (completeEnds[i] ?? 0) <= i
      ) {
        longest = text.length - i;
        break;
      }
  }
  return longest;
}

/** The furthest end of a complete secret that started before each text offset. */
function completeEndsBefore(
  text: string,
  secrets: readonly string[],
): Int32Array {
  const endsAt = new Int32Array(text.length);
  for (const secret of secrets)
    for (let found = text.indexOf(secret); found >= 0; ) {
      endsAt[found] = Math.max(endsAt[found] ?? 0, found + secret.length);
      found = text.indexOf(secret, found + 1);
    }
  const before = new Int32Array(text.length);
  let furthest = 0;
  for (let i = 0; i < text.length; i++) {
    before[i] = furthest;
    furthest = Math.max(furthest, endsAt[i] ?? 0);
  }
  return before;
}

/** Exact secrets replaced in text that arrives in pieces. */
class StreamRedactor {
  private pending = "";
  private readonly secrets: readonly string[];

  constructor(secrets: readonly string[]) {
    this.secrets = [...new Set(secrets.flatMap(serializedForms))]
      .filter((secret) => secret !== "")
      .sort((a, b) => b.length - a.length);
  }

  /** The text safe to let go now, of what has arrived with `text`. */
  push(text: string): string {
    const joined = this.pending + text;
    const held = heldLength(joined, this.secrets);
    this.pending = joined.slice(joined.length - held);
    return redactExact(
      joined.slice(0, joined.length - held),
      STREAM_MARK,
      this.secrets,
    );
  }

  /** What is held back, once the stream has ended: no secret can complete it any more. */
  end(): string {
    const rest = this.pending;
    this.pending = "";
    return redactExact(rest, STREAM_MARK, this.secrets);
  }
}

/** Exact forms a secret can take in streamed text or in a JSON event. */
function serializedForms(secret: string): string[] {
  const encoded = JSON.stringify(secret).slice(1, -1);
  return encoded === secret ? [secret] : [secret, encoded];
}

/** One piped stream of a stage: decoded, and with the stage's secrets replaced where it has any. */
export class StageStream {
  private readonly decoder = new StringDecoder("utf8");
  private readonly redactor: StreamRedactor | null;

  constructor(secrets: readonly string[]) {
    this.redactor = secrets.length === 0 ? null : new StreamRedactor(secrets);
  }

  /** Whether the stream replaces secrets, and so forwards text rather than the bytes it was given. */
  get redacts(): boolean {
    return this.redactor !== null;
  }

  /** The text of `chunk` to keep, and what to forward: the raw bytes when nothing is replaced. */
  take(chunk: Buffer): { text: string; forward: Buffer | string } {
    const decoded = this.decoder.write(chunk);
    if (this.redactor === null) return { text: decoded, forward: chunk };
    const text = this.redactor.push(decoded);
    return { text, forward: text };
  }

  /** The rest, as the stream ends: the text to keep, and what is still to forward. */
  finish(): { text: string; forward: string } {
    const decoded = this.decoder.end();
    if (this.redactor === null) return { text: decoded, forward: "" };
    const text = this.redactor.push(decoded) + this.redactor.end();
    return { text, forward: text };
  }
}
