// The frame reader and writer at their boundaries, and who may write standard
// output while frames are exchanged on it.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  FRAME_BYTES,
  type Frame,
  frameLine,
  FrameReader,
  HANDSHAKE_BYTES,
} from "../../../packages/harness/src/frames.ts";
import type { Outcome } from "../../../packages/harness/src/refusal.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A frame of `kind` that is `size` bytes long with its newline. */
function sized(kind: string, size: number): string {
  const empty = `{"kind":"${kind}","pad":""}\n`.length;
  return `{"kind":"${kind}","pad":"${"x".repeat(size - empty)}"}\n`;
}

/** What a reader makes of the chunks and the end of the input: kinds and refusals. */
function readAll(chunks: Uint8Array[], first?: number): string[] {
  const reader = new FrameReader(first);
  const read = chunks.flatMap((chunk) => [...reader.push(chunk)]);
  const end = reader.end();
  const told = (one: Outcome<Frame>): string =>
    one.ok ? one.value.kind : `refused: ${one.reason}`;
  return [...read.map(told), ...(end.ok ? [] : [`refused: ${end.reason}`])];
}

describe("reading frames", () => {
  test.each([
    ["harness.handshake", HANDSHAKE_BYTES],
    ["worker.cancel", 4 * 1024],
    ["conflict.resolve", FRAME_BYTES],
  ])("a %s frame fits at exactly %i bytes and not at one more", (kind, cap) => {
    expect(readAll([bytes(sized(kind, cap))])).toEqual([kind]);
    expect(readAll([bytes(sized(kind, cap + 1))])[0]).toContain(
      `larger than ${cap} bytes`,
    );
  });

  test("frames split or joined anywhere are the same frames", () => {
    const text = `${sized("a", 100)}${sized("b", 200)}`;
    const whole = bytes(text);
    for (const at of [1, 99, 100, 101, 250])
      expect(readAll([whole.subarray(0, at), whole.subarray(at)])).toEqual([
        "a",
        "b",
      ]);
  });

  test("never holds more than one frame's worth while a newline is awaited", () => {
    const reader = new FrameReader();
    const chunk = bytes("x".repeat(40_000));
    expect([...reader.push(chunk)]).toEqual([]);
    const [refused] = [...reader.push(chunk)];
    expect(refused?.ok).toBe(false);
    expect(reader.waiting).toBe(0);
    // After a refusal nothing more is read, however well formed.
    expect([...reader.push(bytes('\n{"kind":"a"}\n'))]).toEqual([]);
  });

  test("the first frame may have a smaller cap than its kind", () => {
    expect(
      readAll(
        [bytes(sized("owner.duty", HANDSHAKE_BYTES + 1))],
        HANDSHAKE_BYTES,
      ),
    ).toEqual(["refused: a frame is larger than 16384 bytes"]);
  });

  test.each<[string, Uint8Array, string]>([
    ["an empty line", bytes("\n"), "empty line"],
    ["a line that is not JSON", bytes("{\n"), "not one JSON object"],
    ["a list", bytes("[]\n"), "not one JSON object"],
    ["null", bytes("null\n"), "not one JSON object"],
    ["a byte order mark", bytes('\ufeff{"kind":"a"}\n'), "not one JSON object"],
    [
      "bytes that are not UTF-8",
      Uint8Array.of(0x7b, 0xff, 0x7d, 0x0a),
      "not UTF-8",
    ],
    ["a frame without its newline", bytes('{"kind":"a"}'), "inside a frame"],
  ])("%s is refused", (_name, input, reason) => {
    expect(readAll([input])).toEqual([expect.stringContaining(reason)]);
  });
});

test.each([
  ["owner.duty.proposed", FRAME_BYTES],
  ["harness.handshake", HANDSHAKE_BYTES],
])("a %s frame over %i bytes is never written", (kind, cap) => {
  const fits = sized(kind, cap).trimEnd();
  expect(frameLine(kind, fits)).toEqual({ ok: true, value: `${fits}\n` });
  expect(frameLine(kind, `${fits} `).ok).toBe(false);
  // The cap counts bytes, not characters.
  expect(frameLine(kind, "\u20ac".repeat(Math.ceil(cap / 3))).ok).toBe(false);
});

test("only the frame writer reaches standard output", () => {
  const module = join(
    import.meta.dir,
    "../../../packages/harness/src/stdout.ts",
  );
  const program = `
    const { takeStdout } = await import(${JSON.stringify(module)});
    const write = takeStdout();
    console.log("stray log"); console.info("stray info"); console.debug("stray debug");
    console.table([1]); console.dir("stray dir");
    process.stdout.write("stray write\\n");
    await write("a", '{"kind":"a"}');
    const over = await write("a", "x".repeat(70000));
    console.error(over.ok);
  `;
  const run = Bun.spawnSync(
    [process.execPath, "--no-env-file", "-e", program],
    { stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(run, 0, "the guarded program");
  expect(run.stdout.toString()).toBe('{"kind":"a"}\n');
  for (const stray of ["log", "info", "debug", "dir", "write"])
    expect(run.stderr.toString()).toContain(`stray ${stray}`);
  expect(run.stderr.toString()).toContain("false");
});
