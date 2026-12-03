/** A stage's output, redacted for its secrets as it streams: a secret cut anywhere is replaced whole, and nothing of one is let go early. */
import { describe, expect, it } from "bun:test";
import { StageStream } from "../lib/stream-redact.ts";

const SECRET = "sk-or-v1-0123456789abcdef";

/** Feed `text` to a stream in pieces cut at `cuts`, collecting what it lets go after each piece. */
function feed(
  text: string,
  cuts: number[],
): { pieces: string[]; whole: string } {
  const stream = new StageStream([SECRET]);
  const bytes = Buffer.from(text);
  const pieces: string[] = [];
  let from = 0;
  for (const at of [...cuts, bytes.length]) {
    pieces.push(stream.take(bytes.subarray(from, at)).text);
    from = at;
  }
  pieces.push(stream.finish().text);
  return { pieces, whole: pieces.join("") };
}

describe("a stage's streamed output", () => {
  it("replaces a secret cut at every place, and lets no part of it go before the rest arrives", () => {
    const text = `key ${SECRET} done\n`;
    for (let cut = 1; cut < text.length; cut++) {
      const { pieces, whole } = feed(text, [cut]);
      expect(whole).toBe("key <redacted> done\n");
      // What is let go before the rest arrives holds no part of the secret.
      expect(pieces[0] ?? "").not.toContain("sk");
    }
  });

  it("replaces a secret that arrives one byte at a time, beside a multi-byte character", () => {
    const text = `é${SECRET}ü`;
    const bytes = Buffer.byteLength(text);
    const { whole } = feed(
      text,
      Array.from({ length: bytes - 1 }, (_, i) => i + 1),
    );
    expect(whole).toBe("é<redacted>ü");
  });

  it("lets a secret's first part go once the stream ends without the rest", () => {
    const { whole } = feed(`tail ${SECRET.slice(0, 10)}`, [7]);
    expect(whole).toBe(`tail ${SECRET.slice(0, 10)}`);
  });

  it("forwards the bytes it was given when it replaces nothing", () => {
    const stream = new StageStream([]);
    const chunk = Buffer.from([0xff, 0x41]);
    expect(stream.take(chunk).forward).toBe(chunk);
    expect(stream.redacts).toBe(false);
  });

  it("redacts a secret's JSON-serialized form before forwarding it", () => {
    const secret = 'token "quoted\\value"';
    const encoded = JSON.stringify({
      type: "text",
      text: `Question: ${secret}`,
    });
    const stream = new StageStream([secret]);
    const pieces = [
      stream.take(Buffer.from(encoded.slice(0, 31))).forward,
      stream.take(Buffer.from(encoded.slice(31))).forward,
      stream.finish().forward,
    ];

    const forwarded = pieces.join("");
    expect(forwarded).toContain("<redacted>");
    expect(forwarded).not.toContain(secret);
    expect(forwarded).not.toContain(JSON.stringify(secret).slice(1, -1));
  });

  it("does not redact a raw prefix before a longer serialized secret completes", () => {
    const secret = "token-xx\\";
    const serialized = JSON.stringify(secret).slice(1, -1);
    const stream = new StageStream([secret]);
    const pieces = [
      stream.take(Buffer.from(serialized.slice(0, -1))).forward,
      stream.take(Buffer.from(serialized.slice(-1))).forward,
      stream.finish().forward,
    ];

    expect(pieces.join("")).toBe("<redacted>");
  });

  it("does not split a complete self-overlapping secret across emitted and held text", () => {
    const stream = new StageStream(["abababab"]);
    const pieces = [
      stream.take(Buffer.from("ababababa")).forward,
      stream.finish().forward,
    ];

    expect(pieces.join("")).toBe("<redacted>a");
  });

  it("redacts a long self-overlapping secret", () => {
    const secret = "a".repeat(1024);
    const stream = new StageStream([secret]);
    const text = stream.take(Buffer.from("a".repeat(64 * 1024))).forward;

    expect(text).toBe("<redacted>");
  });
});
