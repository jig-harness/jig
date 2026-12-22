// Scope: newline-delimited JSON frames over standard input and output. A
// frame is one JSON object in UTF-8 on one line, and its size counts the
// newline. The reader never holds more than one frame's worth of bytes while
// it waits for the newline, and refuses everything that is not exactly a
// frame; nothing over the cap is ever written.
import { closed, fields, parseJson, text } from "./shape.ts";
import { ok, type Outcome, refuse } from "./refusal.ts";

/** The largest frame, its newline included. */
export const FRAME_BYTES = 64 * 1024;
/** The operations whose frames are smaller. */
const SMALLER: Readonly<Record<string, number>> = {
  "harness.handshake": 16 * 1024,
  "worker.cancel": 4 * 1024,
};
export const HANDSHAKE_BYTES = 16 * 1024;

const limitOf = (kind: string): number =>
  (Object.hasOwn(SMALLER, kind) ? SMALLER[kind] : undefined) ?? FRAME_BYTES;

export interface Frame {
  /** The frame's `kind`, or an empty text when it names none. */
  readonly kind: string;
  /** The line without its newline. */
  readonly body: string;
}

const NEWLINE = 0x0a;
const kindOf = closed({ kind: text(/./) });

const malformed = (problem: string) => refuse("invalid-request", problem);

/** The line as a frame, or why it is not one. */
function frameOf(line: Uint8Array): Outcome<Frame> {
  if (line.length === 0) return malformed("a frame is an empty line");
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      line,
    );
  } catch (error) {
    return malformed(
      `a frame is not UTF-8 (${error instanceof TypeError ? "invalid bytes" : "unreadable"})`,
    );
  }
  const parsed = parseJson(body, fields, "a frame");
  if (!parsed.ok) return malformed("a frame is not one JSON object");
  const named = kindOf({ kind: parsed.value.kind }, "frame");
  const kind = named.ok ? named.value.kind : "";
  return line.length + 1 > limitOf(kind)
    ? malformed(`a ${kind} frame is larger than ${limitOf(kind)} bytes`)
    : ok({ kind, body });
}

/** Cuts a byte stream into frames; after a refusal it reads nothing more. */
export class FrameReader {
  private held: Uint8Array[] = [];
  private size = 0;
  private refused = false;
  private limit: number;

  /** `first` caps the first frame, whose kind is not known until it is read. */
  constructor(first: number = FRAME_BYTES) {
    this.limit = first;
  }

  /** The bytes held back while a newline is awaited. */
  get waiting(): number {
    return this.size;
  }

  /** The frames `chunk` completes, in order, up to the first refusal. */
  *push(chunk: Uint8Array): Generator<Outcome<Frame>> {
    let rest = chunk;
    while (!this.refused && rest.length > 0) {
      const at = rest.indexOf(NEWLINE);
      const part = at < 0 ? rest : rest.subarray(0, at);
      // The newline itself is one of the frame's bytes.
      if (this.size + part.length + 1 > this.limit) {
        yield this.refuse(`a frame is larger than ${this.limit} bytes`);
        return;
      }
      this.held.push(part);
      this.size += part.length;
      if (at < 0) return;
      const frame = frameOf(Buffer.concat(this.held));
      this.held = [];
      this.size = 0;
      this.limit = FRAME_BYTES;
      if (!frame.ok) this.refused = true;
      yield frame;
      rest = rest.subarray(at + 1);
    }
  }

  /** The end of the stream: a partial frame is refused. */
  end(): Outcome<undefined> {
    return this.refused || this.size === 0
      ? ok(undefined)
      : this.refuse("the input ended inside a frame");
  }

  private refuse(problem: string) {
    this.refused = true;
    this.held = [];
    this.size = 0;
    return malformed(problem);
  }
}

/** `body` with its newline when it fits its kind's cap. */
export function frameLine(kind: string, body: string): Outcome<string> {
  const line = `${body}\n`;
  const size = Buffer.byteLength(line, "utf8");
  return size > limitOf(kind)
    ? refuse(
        "internal-defect",
        `a ${kind} frame of ${size} bytes is over the limit of ${limitOf(kind)}`,
      )
    : ok(line);
}
