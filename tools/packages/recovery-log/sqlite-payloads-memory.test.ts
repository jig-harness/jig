import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { checkPayloads } from "../../../packages/hub/src/recovery-log/sqlite-payloads.ts";
import { evidenceOf } from "./sqlite-process.ts";

/** A block of the sweep holds the digests of 32,768 payloads. */
const blockRows = 32_768;
const blockBytes = blockRows * 32;

const payloadAt = (place: number) => new TextEncoder().encode(`${place}`);
const digestAt = (place: number) => evidenceOf("", payloadAt(place)).digest;

function payloads(count: number): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE recovery_payload (digest TEXT, bytes BLOB)");
  const insert = db.query("INSERT INTO recovery_payload VALUES (?,?)");
  db.transaction(() => {
    for (let place = 1; place <= count; place += 1)
      insert.run(digestAt(place), payloadAt(place));
  })();
  return db;
}

test("the sweep keeps its digests in whole blocks of 32 bytes for each payload, without a buffer beside them", async () => {
  using db = payloads(blockRows + 2);
  let taken = 0;
  const { alloc, allocUnsafe, concat, from } = Buffer;
  using _alloc = spyOn(Buffer, "alloc").mockImplementation((size: number) => {
    taken += size;
    return alloc(size);
  });
  using _concat = spyOn(Buffer, "concat").mockImplementation((parts) => {
    const joined = concat(parts);
    taken += joined.length;
    return joined;
  });
  using _unsafe = spyOn(Buffer, "allocUnsafe").mockImplementation((size) => {
    taken += size;
    return allocUnsafe(size);
  });
  using _from = spyOn(Buffer, "from").mockImplementation(((
    ...source: Parameters<typeof from>
  ) => {
    const copy = from(...source);
    taken += copy.length;
    return copy;
  }) as typeof from);
  const checked = await checkPayloads(db);
  expect(taken).toBe(2 * blockBytes);
  // Both sides of the place where the second block begins.
  for (const place of [1, blockRows, blockRows + 1, blockRows + 2])
    expect(checked.has(place, digestAt(place))).toBe(true);
  for (const place of [1, 2])
    expect(checked.has(blockRows + place, digestAt(place))).toBe(false);
  expect(checked.has(blockRows + 3, digestAt(blockRows + 3))).toBe(false);
});
