// Scope: check the payloads of a log in the order in which the file stores
// them. Partitions share the file, so reading them one after another, each
// through its own entries, makes the disk seek for almost every payload.
import { type Database, SQLiteError } from "bun:sqlite";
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
 * 32 bytes each: a log holds a million of them. A log never deletes a payload,
 * so its places are 1, 2, 3 and so on, and a gap means damage. Both the place
 * of a digest here and the next place to look up below rest on that. */
function soundRows() {
  let digests = Buffer.alloc(PAGE_ROWS * DIGEST_BYTES);
  let count = 0;
  return {
    /** Add the next row. False ends the run. */
    add({ place, digest, bytes }: PayloadRow): boolean {
      // SQLite can hold text here, whose digest would be that of its bytes.
      if (!(bytes instanceof Uint8Array)) return false;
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
 * SQLite cannot read or that is damaged it stops. Whoever then reads an entry
 * whose payload it did not cover reads and hashes that payload itself, and
 * names and reports what is wrong with it. */
export async function checkPayloads(db: Database): Promise<CheckedPayloads> {
  const sound = soundRows();
  try {
    // One lookup for each row, not a scan. A scan would also find a row that
    // damage to the table's inner pages hides from every later lookup.
    const payload = db.query<PayloadRow, [number]>(
      "SELECT rowid AS place,digest,bytes FROM recovery_payload WHERE rowid=?",
    );
    for (let place = 1; ; ) {
      const goesOn = measureLoopWork(() => {
        for (const end = place + PAGE_ROWS; place < end; place += 1) {
          const row = payload.get(place);
          if (!row || !sound.add(row)) return false;
        }
        return true;
      });
      if (!goesOn) return sound;
      // The process handles its signals and timers between two pages.
      await new Promise(setImmediate);
    }
  } catch (error) {
    if (!(error instanceof SQLiteError)) throw error;
    return sound;
  }
}
