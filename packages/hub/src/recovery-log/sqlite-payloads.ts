// Scope: check the payloads of a log in the order in which the file stores
// them. Partitions share the file, so reading them one after another, each
// through its own entries, makes the disk seek for almost every payload.
import type { Database } from "bun:sqlite";
import { countLoopRead, measureLoopWork } from "../adapters/loop-stalls.ts";
import { digestBytes } from "./integrity.ts";
import type { CheckedPayloads } from "./port.ts";

const PAGE_ROWS = 256;
const DIGEST_BYTES = 32;
const PREFIX = "sha256:";

interface PayloadRow {
  readonly place: number;
  readonly digest: string;
  readonly bytes: Uint8Array;
}

/** The digests of the longest run of sound payloads from the first row on, in
 * 32 bytes each: a log holds a million of them. */
function soundRows() {
  let digests = Buffer.alloc(PAGE_ROWS * DIGEST_BYTES);
  let count = 0;
  return {
    /** Add the next row. False ends the run. */
    add({ place, digest, bytes }: PayloadRow): boolean {
      countLoopRead(1, bytes.byteLength);
      if (place !== count + 1 || digestBytes(bytes) !== digest) return false;
      const at = count * DIGEST_BYTES;
      if (at === digests.length)
        digests = Buffer.concat([digests, Buffer.alloc(digests.length)]);
      digests.write(digest.slice(PREFIX.length), at, "hex");
      count += 1;
      return true;
    },
    has(place: number | null, digest: string): boolean {
      if (place === null || place < 1 || place > count) return false;
      const at = (place - 1) * DIGEST_BYTES;
      return digest === PREFIX + digests.toString("hex", at, at + DIGEST_BYTES);
    },
  };
}

/** Read and hash every payload once. It judges nothing: at the first row that
 * it cannot read or that is damaged it stops. Whoever then reads an entry
 * whose payload it did not cover reads and hashes that payload itself, and
 * names what is wrong with it. */
export async function checkPayloads(db: Database): Promise<CheckedPayloads> {
  const sound = soundRows();
  try {
    const page = db.query<PayloadRow, [number]>(
      `SELECT rowid AS place,digest,bytes FROM recovery_payload NOT INDEXED
        WHERE rowid>? ORDER BY rowid LIMIT ${PAGE_ROWS}`,
    );
    for (let after = 0; ; after += PAGE_ROWS) {
      const goesOn = measureLoopWork(() => {
        const rows = page.all(after);
        return rows.length > 0 && rows.every((row) => sound.add(row));
      });
      if (!goesOn) return sound;
      // A signal to stop is heard between two pages.
      await new Promise(setImmediate);
    }
  } catch {
    return sound;
  }
}
