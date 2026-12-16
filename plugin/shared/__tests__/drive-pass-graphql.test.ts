import { expect, test } from "bun:test";

import { readRequestDocument } from "../drive-pass-graphql.ts";

function streamOf(chunks: Uint8Array[], close: boolean) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      if (close) controller.close();
    },
  });
}

const half = new Uint8Array(512 * 1024);

test("a closed request document is read whole, up to the limit", async () => {
  const read = await readRequestDocument(streamOf([half, half], true));
  expect(read?.byteLength).toBe(1024 * 1024);
});

test("a request document over the limit is not read", async () => {
  const chunks = [half, half, new Uint8Array(1)];
  expect(await readRequestDocument(streamOf(chunks, true))).toBeUndefined();
});

test("a request document its writer never closes expires", async () => {
  const stalled = streamOf([new Uint8Array([123])], false);
  expect(await readRequestDocument(stalled, 20)).toBeUndefined();
});
