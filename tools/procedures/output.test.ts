/**
 * What a check prints, read within its bounds while it runs: past the bound
 * on standard output the reader asks for the end at once, past the one on
 * standard error it drops the rest and says so.
 */
import { describe, expect, test } from "bun:test";
import { decodeOutput, readBounded } from "./output.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}
const read = async (limit: number, ...chunks: Uint8Array[]) => {
  let exceeded = 0;
  const kept = await readBounded(streamOf(...chunks), limit, () => exceeded++);
  return {
    text: new TextDecoder().decode(kept.bytes),
    full: kept.exceeded,
    exceeded,
  };
};

describe("a bounded stream", () => {
  test("keeps everything up to its bound", async () => {
    expect(await read(6, bytes("abc"), bytes("def"))).toEqual({
      text: "abcdef",
      full: false,
      exceeded: 0,
    });
    expect(await read(6)).toEqual({ text: "", full: false, exceeded: 0 });
  });

  test("keeps exactly its bound, says once that there was more, and reads on to the end", async () => {
    expect(
      await read(4, bytes("abc"), bytes("def"), bytes("ghi"), bytes("jkl")),
    ).toEqual({ text: "abcd", full: true, exceeded: 1 });
  });

  test("asks for the end while the writer is still writing", async () => {
    let ended = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (ended) controller.close();
        else controller.enqueue(new Uint8Array(1024));
      },
    });
    const kept = await readBounded(endless, 4096, () => {
      ended = true;
    });
    expect(kept.exceeded).toBe(true);
    expect(kept.bytes.length).toBe(4096);
  });

  test("a stream that fails ends like a closed one, with what it gave", async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes("kept"));
      },
      pull(controller) {
        controller.error(new Error("reset"));
      },
    });
    const kept = await readBounded(broken, 100, () => undefined);
    expect(new TextDecoder().decode(kept.bytes)).toBe("kept");
    expect(kept.broken).toBe(true);
  });
});

describe("output that broke off", () => {
  const whole = { bytes: bytes("{}"), exceeded: false };
  const cut = { ...whole, broken: true };
  test.each([
    ["standard output", cut, whole],
    ["standard error", whole, cut],
  ])("fails a check when it was its %s", (_name, stdout, stderr) => {
    expect(decodeOutput(stdout, stderr)).toMatchObject({
      ok: false,
      failure: { code: "check-failed" },
    });
  });
});

describe("decoding", () => {
  test("gives both texts as printed", () => {
    expect(
      decodeOutput(
        { bytes: bytes('{"é":1}'), exceeded: false },
        { bytes: bytes("note\n"), exceeded: false },
      ),
    ).toEqual({ ok: true, value: { stdout: '{"é":1}', stderr: "note\n" } });
  });

  test("a byte order mark stays, since a strict parser must see it", () => {
    const marked = decodeOutput(
      { bytes: bytes("﻿{}"), exceeded: false },
      { bytes: new Uint8Array(0), exceeded: false },
    );
    expect(marked.ok && marked.value.stdout).toBe("﻿{}");
  });

  test.each([
    ["standard output", [0xff], []],
    ["standard output", [0xc3], []],
    ["standard error", [], [0x61, 0xff, 0x62]],
    ["standard error", [], [0xe2, 0x82]],
  ])("%s that is not UTF-8 is refused", (name, stdout, stderr) => {
    const decoded = decodeOutput(
      { bytes: new Uint8Array(stdout), exceeded: false },
      { bytes: new Uint8Array(stderr), exceeded: false },
    );
    expect(decoded).toMatchObject({
      ok: false,
      failure: { code: "check-failed" },
    });
    expect(!decoded.ok && decoded.failure.reason).toContain(name);
  });

  test("dropped diagnostics end with a fixed line, on a whole character", () => {
    const cut = decodeOutput(
      { bytes: new Uint8Array(0), exceeded: false },
      { bytes: bytes("ab€").subarray(0, 4), exceeded: true },
    );
    expect(cut.ok && cut.value.stderr).toBe(
      "ab\n[the rest of standard error was dropped at its bound]\n",
    );
    const wrong = decodeOutput(
      { bytes: new Uint8Array(0), exceeded: false },
      { bytes: new Uint8Array([0xff, 0x61, 0x62, 0x63, 0x64]), exceeded: true },
    );
    expect(wrong.ok).toBe(false);
  });
});
