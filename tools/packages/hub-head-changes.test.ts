// The kept changes of each pull request's head (`head_change`), held to the reads
// they are made from: whatever arrives, late or twice, and whatever is trimmed,
// on both engines, in an upgraded Hub and after a replay of the recovery log.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { SQL } from "bun";
import { recoveryRows } from "../../packages/hub/src/storage/row-changes.ts";
import { migratePostgresHub } from "../../packages/hub/src/storage/postgres/schema.ts";
import {
  migrateHub,
  migrations,
  withoutHeadChanges,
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
    observation?: Record<"headSha" | "state" | "closedAtMs", unknown>;
  };
  try {
    said = JSON.parse(details);
  } catch {
    return undefined;
  }
  const head = said.observation?.headSha;
  if (said.trust !== "trusted" || typeof head !== "string") return undefined;
  if (!/^[0-9a-f]{40}$/.test(head)) return undefined;
  const { state, closedAtMs } = said.observation ?? {};
  return {
    head,
    state: typeof state === "string" ? state : null,
    closedMs: Number.isSafeInteger(closedAtMs) ? closedAtMs : null,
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

/** What a stored document may hold where a time belongs. */
const CLOSING_TIMES = [
  1_700_000_000_000,
  1_700_000_000_001,
  "unknown",
  "1700000000000",
  1.5,
  1e300,
];

function readFrom(pick: (below: number) => number, serial: number): Read {
  const details = () => {
    const kind = pick(12);
    if (kind === 0) return "{";
    if (kind === 1) return "[]";
    const observation = {
      // Few heads, so that a head often comes back.
      headSha:
        kind === 2
          ? ["not a head", 7, null, ["a"]][pick(4)]
          : String(pick(3)).repeat(40),
      ...(pick(4) ? { state: ["open", "closed", "merged", 1][pick(4)] } : {}),
      ...(pick(3) ? { closedAtMs: CLOSING_TIMES[pick(6)] } : {}),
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

/** An open pull request's read that names this head. */
const headAt = (revision: number, observedMs: number, digit: string): Read => ({
  binding: "pull-0",
  source: "forge",
  eventId: "event",
  revision,
  observedMs,
  details: JSON.stringify({
    trust: "trusted",
    observation: { headSha: digit.repeat(40), state: "open" },
  }),
});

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

test("the release before gets the schema it knows with every read, and an upgrade makes the changes again", () => {
  using db = hub();
  using before = new Database(":memory:");
  for (const step of migrations.slice(0, HEADS_VERSION - 1)) before.exec(step);
  const schemaOf = (from: Database) =>
    from
      .query(
        "SELECT type,name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name",
      )
      .values();
  const stored = () =>
    db.query("SELECT * FROM observation ORDER BY revision").values();
  const reads = some(200);
  db.run(insertOf(reads));
  const all = stored();
  withoutHeadChanges(db);
  expect(schemaOf(db)).toEqual(schemaOf(before));
  expect(Number(db.query("PRAGMA user_version").values()[0]?.[0])).toBe(
    HEADS_VERSION - 1,
  );
  expect(stored()).toEqual(all);
  // The release before keeps on reading, and trims what is old.
  const more = [headAt(900, 9_000, "e"), headAt(901, 9_001, "f")];
  db.run(insertOf(more));
  db.run(removalOf(reads.slice(0, 50)));
  using upgraded = Database.deserialize(db.serialize());
  migrateHub(upgraded);
  expect(keptIn(upgraded)).toEqual(changesOf([...reads.slice(50), ...more]));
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
  db.exec("COMMIT");
  // A write that the recording does not know is still refused beside a read, and
  // so is one to the kept changes that the reads do not tell of.
  const [known] = db
    .query<{ revision: bigint }, []>("SELECT revision FROM head_change")
    .all();
  const which = `WHERE revision=${known?.revision}`;
  for (const direct of [
    "INSERT INTO partition_head VALUES ('repo:s','repo',0,NULL,NULL)",
    `INSERT INTO head_change VALUES ('repo:r','pull-0',9999,1,'none','${"d".repeat(40)}',NULL,NULL)`,
    `DELETE FROM head_change ${which}`,
    `UPDATE head_change SET state='other' ${which}`,
    `UPDATE head_change SET revision=9998 ${which}`,
  ]) {
    db.exec("BEGIN");
    const entry = recording("repo:r");
    db.run(insertOf([headAt(500, 5_000, "e")]));
    expect(() => entry(), "the read alone").not.toThrow();
    db.run(direct);
    expect(() => entry(), direct).toThrow("invalid recovery row change");
    db.exec("ROLLBACK");
  }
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
    for (const refused of [
      "UPDATE observation SET details='{}' WHERE source='forge'",
      "DELETE FROM head_change",
      "UPDATE head_change SET state='other'",
      "INSERT INTO head_change(p,binding,observed_ms,revision,event_id,head) VALUES ('repo:r','pull-0',9999,1,'none','d')",
    ])
      expect(
        await sql.unsafe(refused).then(
          () => "accepted",
          (error: { errno?: unknown }) => String(error.errno),
        ),
        refused,
      ).toMatch(/^23/);
    await sql.unsafe("UPDATE observation SET boundary='[]',details=details");
  },
  120_000,
);

test.skipIf(!address)(
  "two PostgreSQL transactions at once keep the changes of both",
  async () => {
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const sql = database.owner;
    await migratePostgresHub(sql);
    await sql.unsafe(HOME);
    // The head goes to b and back. Whoever sees only its own read keeps less.
    const [first, back, there] = [
      headAt(1, 1_000, "a"),
      headAt(3, 3_000, "a"),
      headAt(2, 2_000, "b"),
    ];
    await sql.unsafe(insertOf([first]));
    const [holder, waiter] = [0, 1].map(
      () => new SQL(database.url, { max: 1 }),
    ) as [SQL, SQL];
    try {
      const written = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const one = holder.begin(async (tx) => {
        await tx.unsafe(insertOf([back]));
        written.resolve();
        await release.promise;
      });
      await written.promise;
      let isDone = false;
      const two = waiter
        .unsafe(insertOf([there]))
        .execute()
        .finally(() => {
          isDone = true;
        });
      const isWaiting = async () =>
        (
          await sql.unsafe(
            "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
          )
        ).length > 0;
      const deadline = Date.now() + 10_000;
      while (!isDone && !(await isWaiting()) && Date.now() < deadline)
        await Bun.sleep(10);
      expect(isDone).toBe(false);
      release.resolve();
      await Promise.all([one, two]);
    } finally {
      await Promise.all([
        holder.close({ timeout: 1 }),
        waiter.close({ timeout: 1 }),
      ]);
    }
    const kept = await sql.unsafe(
      "SELECT revision,head FROM head_change ORDER BY observed_ms",
    );
    expect(
      kept.map((row: { revision: unknown }) => Number(row.revision)),
    ).toEqual([1, 2, 3]);
  },
  60_000,
);
