// The kept changes of each pull request's head (`head_change`), held to the reads
// they are made from: whatever arrives, late or twice, and whatever is trimmed,
// on both engines, in an upgraded Hub and after a replay of the recovery log.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { recoveryRows } from "../../packages/hub/src/storage/row-changes.ts";
import { migratePostgresHub } from "../../packages/hub/src/storage/postgres/schema.ts";
import {
  migrateHub,
  migrations,
} from "../../packages/hub/src/storage/schema.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const HEADS_VERSION = 13;

interface Read {
  readonly binding: string;
  readonly source: string;
  readonly eventId: string;
  readonly revision: number;
  readonly observedMs: number;
  readonly details: string;
}

/** What this program would read of the head, by itself and not by the schema. */
function headOf({ source, details }: Read) {
  if (source !== "forge") return undefined;
  let said: {
    trust?: unknown;
    observation?: { headSha?: unknown; state?: string; closedAtMs?: number };
  };
  try {
    said = JSON.parse(details);
  } catch {
    return undefined;
  }
  const head = said.observation?.headSha;
  if (said.trust !== "trusted" || typeof head !== "string") return undefined;
  if (!/^[0-9a-f]{40}$/.test(head)) return undefined;
  return {
    head,
    state: said.observation?.state ?? null,
    closedMs: said.observation?.closedAtMs ?? null,
  };
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const inOrder = (a: Read, b: Read) =>
  byText(a.binding, b.binding) ||
  a.observedMs - b.observedMs ||
  a.revision - b.revision ||
  byText(a.eventId, b.eventId);

/** The changes that these reads tell of. */
function changesOf(reads: Iterable<Read>): string[] {
  const earlier = new Map<string, string>();
  return [...reads].sort(inOrder).flatMap((read) => {
    const said = headOf(read);
    if (!said) return [];
    const { head, state, closedMs } = said;
    const isNew = earlier.get(read.binding) !== head;
    earlier.set(read.binding, head);
    if (!isNew && state !== "closed" && state !== "merged") return [];
    return [
      JSON.stringify([
        read.binding,
        read.observedMs,
        read.revision,
        read.eventId,
        head,
        state,
        closedMs,
      ]),
    ];
  });
}

/** Numbers that look random and are the same in every run. */
function numbers(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >>> 8) % below;
  };
}

function readFrom(pick: (below: number) => number, serial: number): Read {
  const details = () => {
    const kind = pick(12);
    if (kind === 0) return "{";
    if (kind === 1) return "[]";
    const observation = {
      // Few heads, so that a head often comes back.
      headSha: kind === 2 ? "not a head" : String(pick(3)).repeat(40),
      ...(pick(4) ? { state: ["open", "closed", "merged"][pick(3)] } : {}),
      ...(pick(3) ? {} : { closedAtMs: 1_700_000_000_000 + pick(5) }),
      title: ["zero \u0000", "half \ud800", 'a "quote" \\u0000'][pick(3)],
    };
    return JSON.stringify({
      trust: kind === 3 ? "connector" : "trusted",
      observation,
    });
  };
  return {
    binding: `pull-${pick(3)}`,
    source: pick(10) ? "forge" : "forge-thread",
    eventId: `event-${pick(4)}`,
    revision: serial,
    // Few times, so that reads come late and at the same moment.
    observedMs: 1_000 + pick(30),
    details: details(),
  };
}

const COLUMNS =
  "p,source,event_id,revision,binding,observed_ms,coverage,details";
const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;
const valuesOf = (read: Read) =>
  `('repo:r',${quoted(read.source)},${quoted(read.eventId)},${read.revision},${quoted(read.binding)},${read.observedMs},'complete',${quoted(read.details)})`;
const insertOf = (reads: readonly Read[]) =>
  `INSERT INTO observation(${COLUMNS}) VALUES ${reads.map(valuesOf).join()}`;
const removalOf = (reads: readonly Read[]) =>
  `DELETE FROM observation WHERE revision IN (${reads.map(({ revision }) => revision).join()})`;
const KEPT = `SELECT binding,observed_ms,revision,event_id,head,state,closed_ms
  FROM head_change ORDER BY binding,observed_ms,revision,event_id`;
const HOME = "INSERT INTO partition_head VALUES ('repo:r','repo',0,NULL,NULL)";

/** Write and remove reads, some in one statement, and compare after each. */
async function trial(
  seed: number,
  run: (text: string) => unknown,
  kept: () => Promise<string[]> | string[],
  steps: number,
) {
  const pick = numbers(seed);
  const live = new Map<number, Read>();
  let serial = 0;
  let compared = 0;
  for (let step = 0; step < steps; step++) {
    const size = 1 + (pick(3) ? 0 : pick(6));
    if (live.size > 25 || (live.size > 0 && pick(5) < 2)) {
      const all = [...live.values()];
      const gone = Array.from({ length: size }, () => all[pick(all.length)]);
      const found = gone.filter((read) => read !== undefined);
      await run(removalOf(found));
      for (const { revision } of found) live.delete(revision);
    } else {
      const added = Array.from({ length: size }, () =>
        readFrom(pick, ++serial),
      );
      await run(insertOf(added));
      for (const read of added) live.set(read.revision, read);
    }
    const expected = changesOf(live.values());
    compared += expected.length;
    expect(await kept(), `seed ${seed}, step ${step}`).toEqual(expected);
  }
  // The comparison is worth something only where there was something to keep.
  expect(compared).toBeGreaterThan(steps);
}

const keptIn = (db: Database) =>
  db
    .query(KEPT)
    .values()
    .map((row) =>
      JSON.stringify(
        row.map((cell) => (typeof cell === "bigint" ? Number(cell) : cell)),
      ),
    );

function hub() {
  using made = new Database(":memory:");
  migrateHub(made);
  made.run(HOME);
  return Database.deserialize(made.serialize(), {
    strict: true,
    safeIntegers: true,
  });
}

test("the kept changes of a head are those that its reads tell of", async () => {
  for (let seed = 1; seed <= 12; seed++) {
    using db = hub();
    await trial(
      seed,
      (text) => db.run(text),
      () => keptIn(db),
      150,
    );
  }
});

const some = (count: number) => {
  const pick = numbers(99);
  return Array.from({ length: count }, (_, at) => readFrom(pick, at + 1));
};

test("an upgraded Hub has the changes that its stored reads tell of", () => {
  using db = new Database(":memory:");
  for (const step of migrations.slice(0, HEADS_VERSION - 1)) db.exec(step);
  db.run(HOME);
  const reads = some(200);
  db.run(insertOf(reads));
  db.exec(migrations[HEADS_VERSION - 1] ?? "");
  expect(keptIn(db)).toEqual(changesOf(reads));
  expect(keptIn(db).length).toBeGreaterThan(20);
});

test("a stored read cannot be rewritten, and what is no part of it can", () => {
  using db = hub();
  db.run(insertOf(some(20)));
  const before = keptIn(db);
  for (const change of [
    "details='{}'",
    "observed_ms=observed_ms+1",
    "source='other'",
  ])
    expect(() =>
      db.run(`UPDATE observation SET ${change} WHERE source='forge'`),
    ).toThrow("immutable");
  db.run("UPDATE observation SET boundary='[]',details=details");
  expect(keptIn(db)).toEqual(before);
});

test("replaying the log makes the changes again, and the log leaves them out", () => {
  using db = hub();
  using copy = hub();
  db.exec("BEGIN");
  const recording = recoveryRows(db).capture();
  const replayed = recoveryRows(copy);
  const reads = some(60);
  const decide = (text: string) => {
    const entry = recording("repo:r");
    db.run(text);
    const bytes = entry();
    expect(new TextDecoder().decode(bytes)).not.toContain("head_change");
    replayed.apply("repo:r", bytes);
    expect(keptIn(copy)).toEqual(keptIn(db));
  };
  for (const read of reads) decide(insertOf([read]));
  decide(removalOf(reads.slice(10, 40)));
  expect(keptIn(db).length).toBeGreaterThan(5);
  // A write that the recording does not know is still refused beside them.
  const entry = recording("repo:r");
  db.run(
    insertOf([
      { ...readFrom(numbers(7), 500), source: "forge", observedMs: 5_000 },
    ]),
  );
  db.run("INSERT INTO partition_head VALUES ('repo:s','repo',0,NULL,NULL)");
  expect(() => entry()).toThrow("invalid recovery row change");
  db.exec("ROLLBACK");
});

test.skipIf(!address)(
  "PostgreSQL keeps the same changes",
  async () => {
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const sql = database.owner;
    await migratePostgresHub(sql, { target: HEADS_VERSION - 1 });
    await sql.unsafe(HOME);
    const reads = some(200);
    await sql.unsafe(insertOf(reads));
    await migratePostgresHub(sql);
    const kept = async () =>
      (await sql.unsafe(KEPT)).map((row: Record<string, unknown>) =>
        JSON.stringify([
          row.binding,
          Number(row.observed_ms),
          Number(row.revision),
          row.event_id,
          row.head,
          row.state,
          row.closed_ms === null ? null : Number(row.closed_ms),
        ]),
      );
    expect(await kept()).toEqual(changesOf(reads));
    for (let seed = 1; seed <= 4; seed++) {
      await sql.unsafe("DELETE FROM observation");
      expect(await kept()).toEqual([]);
      await trial(seed, (text) => sql.unsafe(text), kept, 120);
    }
    const refusal = await sql
      .unsafe("UPDATE observation SET details='{}' WHERE source='forge'")
      .then(
        () => "accepted",
        (error: { errno?: unknown }) => String(error.errno),
      );
    expect(refusal).toMatch(/^23/);
    await sql.unsafe("UPDATE observation SET boundary='[]',details=details");
  },
  120_000,
);
