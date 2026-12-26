import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  enableLoopStalls,
  type LoopStall,
  observeLoopPass,
} from "../../../packages/hub/src/adapters/loop-stalls.ts";
import {
  type CheckedPayloads,
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryCheckpoint,
} from "../../../packages/hub/src/recovery-log/port.ts";
import {
  createSqliteRecoveryLog,
  openSqliteRecoveryLog,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import { initialFence } from "./fixture.ts";
import { damageLog } from "./local-anchor.ts";
import { entry, evidenceOf } from "./sqlite-process.ts";

type Log = ReturnType<typeof openSqliteRecoveryLog>;

const partitions = ["directory", "work"];
const perPartition = 3;
const payloadBytes = 1_000;

let directory: string;
let path: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "jig-sqlite-payloads-"));
  path = join(directory, "log.sqlite");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

/** A log whose partitions take turns, as a Hub writes them. */
async function filled() {
  createSqliteRecoveryLog(path, "hub", partitions);
  using log = openSqliteRecoveryLog(path);
  const heads = new Map<string, RecoveryCheckpoint>();
  for (let seq = 1; seq <= perPartition; seq += 1)
    for (const partition of partitions) {
      const previous = heads.get(partition) ?? EMPTY_RECOVERY_CHECKPOINT;
      const payload = new Uint8Array(payloadBytes).fill(
        seq * 10 + partitions.indexOf(partition),
      );
      const appended = await log.append({
        ...entry(`${partition}-${seq}`, previous),
        partition,
        payload,
        payloadDigest: evidenceOf("", payload).digest,
      });
      if (!appended.ok) throw new TypeError(appended.code);
      heads.set(partition, appended.value);
    }
  return heads;
}

/** The tail of every partition after its head in `heads`. */
async function readTails(
  log: Log,
  heads: ReadonlyMap<string, RecoveryCheckpoint>,
  checked: CheckedPayloads | undefined,
) {
  const answers = [];
  for (const partition of partitions) {
    const { seq, digest } = heads.get(partition) ?? EMPTY_RECOVERY_CHECKPOINT;
    answers.push(
      await log.readTail({
        ...initialFence,
        partition,
        localHead: { seq, digest },
        includeLocalEntry: true,
        checked,
      }),
    );
  }
  return answers;
}

/** What one pass over all partitions answers, with or without the sweep. */
const pass = async (
  log: Log,
  heads: ReadonlyMap<string, RecoveryCheckpoint>,
  swept: boolean,
) => readTails(log, heads, swept ? await log.checkPayloads() : undefined);

const payloadOf = (partition: string, seq: number) =>
  `(SELECT payload_digest FROM recovery_entry WHERE p='${partition}' AND seq=${seq})`;

/** The payload bytes that `work` reads, and what it returns. */
async function bytesReadBy<T>(work: () => Promise<T>) {
  const stalls: LoopStall[] = [];
  let time = 0;
  using _monitor = enableLoopStalls({
    emit: (stall) => stalls.push(stall),
    limitMs: 0,
    now: () => (time += 1),
  });
  const value = await observeLoopPass("startup.recovery", work);
  await new Promise(setImmediate);
  return { value, bytes: stalls.reduce((sum, { bytes }) => sum + bytes, 0) };
}

test("the sweep reads every payload once, and no entry reads its own again", async () => {
  const heads = await filled();
  using log = openSqliteRecoveryLog(path);
  const all = partitions.length * perPartition * payloadBytes;
  const sweep = await bytesReadBy(() => log.checkPayloads());
  expect(sweep.bytes).toBe(all);
  const tails = await bytesReadBy(() => readTails(log, heads, sweep.value));
  expect(tails.bytes).toBe(0);
  const alone = await bytesReadBy(() => readTails(log, heads, undefined));
  expect(alone.bytes).toBe(all);
  expect(tails.value).toEqual(alone.value);
});

test("a checkpoint in the middle of a log splits what is read again", async () => {
  const heads = await filled();
  using log = openSqliteRecoveryLog(path);
  const first = await log.readTail({
    ...initialFence,
    partition: "work",
    localHead: EMPTY_RECOVERY_CHECKPOINT,
  });
  const middle = first.ok ? first.value.entries[1] : undefined;
  if (!middle) throw new TypeError("expected three entries");
  const local = new Map([...heads, ["work", middle] as const]);
  const checked = await log.checkPayloads();
  const { value, bytes } = await bytesReadBy(() =>
    readTails(log, local, checked),
  );
  expect(bytes).toBe(payloadBytes);
  expect(value).toEqual(await readTails(log, local, undefined));
  expect(value[1]).toMatchObject({
    ok: true,
    value: { entries: [{ seq: 3 }], localEntry: { opId: "work-2" } },
  });
});

test("the sweep covers each payload at its own place only", async () => {
  await filled();
  using log = openSqliteRecoveryLog(path);
  const checked = await log.checkPayloads();
  const digestOf = (fill: number) =>
    evidenceOf("", new Uint8Array(payloadBytes).fill(fill)).digest;
  expect(checked?.has(1, digestOf(10))).toBe(true);
  expect(checked?.has(6, digestOf(31))).toBe(true);
  expect(checked?.has(2, digestOf(10))).toBe(false);
  for (const place of [null, 0, -1, 7])
    expect(checked?.has(place, digestOf(10))).toBe(false);
});

test("entries after the caller's checkpoint still come with their payloads", async () => {
  await filled();
  using log = openSqliteRecoveryLog(path);
  const none = new Map<string, RecoveryCheckpoint>();
  const answers = await pass(log, none, true);
  expect(answers).toEqual(await pass(log, none, false));
  expect(answers[1]).toMatchObject({
    ok: true,
    value: {
      entries: [11, 21, 31].map((fill) => ({
        payload: new Uint8Array(payloadBytes).fill(fill),
      })),
    },
  });
});

const damages: readonly [what: string, statement: string, answer: object][] = [
  [
    "a changed payload",
    `UPDATE recovery_payload SET bytes=X'00' WHERE digest=${payloadOf("work", 2)}`,
    { ok: false, code: "payload-digest-mismatch", seq: 2 },
  ],
  [
    "a changed first payload",
    `UPDATE recovery_payload SET bytes=X'00' WHERE digest=${payloadOf("work", 1)}`,
    { ok: false, code: "payload-digest-mismatch", seq: 1 },
  ],
  [
    "a payload that is text of the same bytes",
    `UPDATE recovery_payload SET bytes=CAST(bytes AS TEXT) WHERE digest=${payloadOf("work", 2)}`,
    { ok: false, code: "payload-missing", seq: 2 },
  ],
  [
    "a lost payload",
    `DELETE FROM recovery_payload WHERE digest=${payloadOf("work", 2)}`,
    { ok: false, code: "payload-missing", seq: 2 },
  ],
  [
    "an entry that names another sound payload",
    `UPDATE recovery_entry SET payload_digest=${payloadOf("directory", 1)} WHERE p='work' AND seq=3`,
    { ok: false, code: "entry-digest-mismatch", seq: 3 },
  ],
  [
    "a lost entry",
    "DELETE FROM recovery_entry WHERE p='work' AND seq=2",
    { ok: false, code: "history-gap", seq: 2 },
  ],
  [
    "a payload under another's digest",
    `UPDATE recovery_payload SET bytes=(SELECT bytes FROM recovery_payload WHERE digest=${payloadOf("work", 1)})
      WHERE digest=${payloadOf("work", 3)}`,
    { ok: false, code: "payload-digest-mismatch", seq: 3 },
  ],
];

for (const [what, statement, answer] of damages)
  test(`${what} gives the same refusal with the sweep as without it`, async () => {
    const heads = await filled();
    using log = openSqliteRecoveryLog(path);
    expect(damageLog(path, statement, true)).toBe(1);
    const answers = await pass(log, heads, true);
    expect(answers[1]).toEqual(answer as (typeof answers)[number]);
    expect(answers).toEqual(await pass(log, heads, false));
  });

test("a payload stored after the sweep is read with its entry", async () => {
  const heads = await filled();
  using log = openSqliteRecoveryLog(path);
  const checked = await log.checkPayloads();
  const previous = heads.get("work") ?? EMPTY_RECOVERY_CHECKPOINT;
  const appended = await log.append(entry("work-later", previous));
  if (!appended.ok) throw new TypeError(appended.code);
  damageLog(
    path,
    `UPDATE recovery_payload SET bytes=X'00' WHERE digest=${payloadOf("work", 4)}`,
    true,
  );
  expect(
    await log.readTail({
      ...initialFence,
      partition: "work",
      localHead: appended.value,
      checked,
    }),
  ).toEqual({ ok: false, code: "payload-digest-mismatch", seq: 4 });
});

/** Where the file keeps the highest place under the first child of the payload
 * table's root page. A lookup goes by it, and a scan does not. */
function innerKey(file: Buffer): number {
  using db = new Database(path, { readonly: true });
  const root = db
    .query<{ rootpage: number }, []>(
      "SELECT rootpage FROM sqlite_schema WHERE name='recovery_payload'",
    )
    .get();
  const page = ((root?.rootpage ?? 0) - 1) * file.readUInt16BE(16);
  if (file[page] !== 5) throw new TypeError("expected an inner page");
  // A cell is the child's page number in 4 bytes, and then this place.
  return page + file.readUInt16BE(page + 12) + 4;
}

test("a payload that a lookup can no longer reach is not covered by the sweep", async () => {
  const heads = await filled();
  using log = openSqliteRecoveryLog(path);
  // The first write of a run moves everything into the main file.
  expect(await log.recordRun(initialFence, null)).toMatchObject({ ok: true });
  const file = readFileSync(path);
  const at = innerKey(file);
  expect(file[at]).toBeGreaterThan(1);
  const disk = openSync(path, "r+");
  writeSync(disk, Uint8Array.of(1), 0, 1, at);
  closeSync(disk);
  const refused = [{ ok: false, code: "unavailable" }];
  const alone = await pass(log, heads, false);
  expect(alone.filter(({ ok }) => !ok)).toEqual(
    expect.arrayContaining(refused),
  );
  expect(await pass(log, heads, true)).toEqual(alone);
});
