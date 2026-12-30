// Scope: the one record that stays of a wait that is over: for a check, for a
// base branch that is red, and for a host with room. SQLite and PostgreSQL
// keep the same.
import type { PlaceLook } from "../../packages/hub/src/storage/place-waits.ts";
import { expect, test } from "bun:test";
import {
  accepted,
  type databaseAt,
  onPostgres,
  unchanged,
} from "./hub-storage-fixture.ts";
import {
  type Found,
  MINUTE,
  openPulls,
  run,
} from "./hub-storage-open-pulls-fixture.ts";
import { pull, sha } from "./hub-storage-read-fixture.ts";
import {
  checkNode,
  setupPull,
  WORK,
} from "./hub-storage-older-base-fixture.ts";
import { recoveryFixture, runner } from "./hub-storage-recovery-fixture.ts";

type Database = ReturnType<typeof databaseAt>;
interface Row {
  readonly p: string;
  readonly entity: string;
  readonly binding: string;
  readonly occurred_ms: number | bigint;
  readonly body: string;
}

/** Each kept wait: its reason, and from which minute to which. */
const kept = (db: Database) =>
  db
    .query<Row, []>(
      "SELECT p,entity,binding,occurred_ms,body FROM event_record WHERE family='ended-wait' ORDER BY p,entity,revision",
    )
    .all()
    .map(({ body, occurred_ms, ...row }) => {
      const { reason, sinceMs, cut, version: _, ...more } = JSON.parse(body);
      expect(more).toEqual({});
      return {
        ...row,
        wait: [
          reason,
          sinceMs / MINUTE,
          Number(occurred_ms) / MINUTE,
          ...(cut === undefined ? [] : [cut === true ? "cut" : cut]),
        ],
      };
    });
const waits = (db: Database) => kept(db).map(({ wait }) => wait);

const pending = (id = "gates-1"): Found => ({
  checks: [run("gates", "pending", id)],
  red: [],
});
const passed: Found = { checks: [run("gates", "passed")], red: [] };
const baseRed: Found = {};
/** The check fails on the base too, beside others. */
const outside: Found = {
  checks: [run("gates", "failed")],
  red: ["gates"],
};
const reviewer = run("review-bot", "pending");
const byReviewer = { reviewerPattern: "^review-bot$" };

/** One read each minute, from minute 1 on. The first one is read twice. */
async function reads(
  on: Awaited<ReturnType<typeof openPulls>>,
  found: readonly Found[],
  number = 7,
) {
  for (const [n, each] of found.entries()) {
    if (n) on.pass(1);
    await on.read(number, each);
  }
}

const STRETCHES: readonly [
  string,
  readonly Found[],
  readonly (readonly [string, number, number])[],
][] = [
  ["a check that ends", [pending(), pending(), passed], [["checks", 1, 3]]],
  [
    "a check that is new on another commit",
    [
      pending(),
      { ...pending("gates-2"), head: sha("d") },
      { ...pending("gates-2"), head: sha("d"), base: sha("e") },
      { ...passed, head: sha("d"), base: sha("e") },
    ],
    [["checks", 1, 4]],
  ],
  [
    "another check of the same commit",
    [pending(), { checks: [run("types", "pending")], red: [] }, passed],
    [["checks", 1, 3]],
  ],
  [
    "a required check that has not appeared",
    [
      { checks: [], red: [], policy: { requiredChecks: ["gates"] } },
      { ...passed, policy: { requiredChecks: ["gates"] } },
    ],
    [["checks", 1, 2]],
  ],
  [
    "a check beside the reviewer",
    [
      {
        checks: [run("gates", "pending"), reviewer],
        red: [],
        policy: byReviewer,
      },
      {
        checks: [run("gates", "passed"), reviewer],
        red: [],
        policy: byReviewer,
      },
    ],
    [["checks", 1, 2]],
  ],
  [
    "the reviewer alone",
    [
      { checks: [reviewer], red: [], policy: byReviewer },
      {
        checks: [],
        red: [],
        policy: { ...byReviewer, requiredChecks: ["review-bot"] },
      },
      { checks: [], red: [], policy: byReviewer },
    ],
    [],
  ],
  ["a red base", [baseRed, baseRed, passed], [["base-red", 1, 3]]],
  [
    "a red base with another commit on both sides and another run",
    [
      baseRed,
      { ...baseRed, head: sha("d") },
      { ...baseRed, head: sha("d"), base: sha("e") },
      {
        ...baseRed,
        checks: [run("gates", "failed", "gates-2")],
        head: sha("d"),
        base: sha("e"),
      },
      passed,
    ],
    [["base-red", 1, 5]],
  ],
  [
    "a check and then a red base",
    [pending(), outside, passed],
    [
      ["checks", 1, 2],
      ["base-red", 2, 3],
    ],
  ],
  [
    "reads between that can't tell",
    [
      pending(),
      { ...pending(), mergeable: "UNKNOWN" },
      { ...pending("gates-2"), head: sha("d") },
      passed,
    ],
    [["checks", 1, 4]],
  ],
  [
    "a pull that closes",
    [pending(), { ...pending(), state: "closed" }],
    [["checks", 1, 2]],
  ],
  ["no wait", [passed, passed], []],
];

test("each stretch keeps one record, of the pull request that waited", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  const expected = [];
  // Each case has a pull request of its own.
  for (const [n, [name, found, stretches]] of STRETCHES.entries()) {
    const number = 20 + n;
    const entity = `["pull",${number}]`;
    const before = on.now() / MINUTE - 1;
    await reads(on, found, number);
    const own = stretches.map(([reason, from, to]) => ({
      p: 'repo:["forge","repository"]',
      entity,
      binding: '["repository"]',
      wait: [reason, before + from, before + to],
    }));
    expect(
      kept(f.db).filter((row) => row.entity === entity),
      name,
    ).toEqual(own);
    expected.push(...own);
    on.pass(1);
  }
  // The last read again, also after a start, keeps nothing more.
  const again = async () => {
    for (const [n, [, found]] of STRETCHES.entries())
      await on.read(20 + n, found.at(-1));
  };
  await again();
  await on.reopen("reconcile");
  await again();
  expect(kept(f.db)).toEqual(expected);
});

test("a time without a read cuts the record where the last read stopped to speak", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(7, pending());
  on.pass(60);
  await on.reopen("reconcile");
  // Another run waits now. Nobody knows what was in between.
  await on.read(7, { ...pending("gates-2"), head: sha("d") });
  expect(waits(f.db)).toEqual([["checks", 1, 3, "cut"]]);
  on.pass(1);
  await on.read(7, passed);
  expect(waits(f.db)).toEqual([
    ["checks", 1, 3, "cut"],
    ["checks", 61, 62],
  ]);
});

test.each<[string, Found, string]>([
  ["check", pending(), "checks"],
  ["red base", baseRed, "base-red"],
])(
  "the same run of a %s after a long time without a read goes on",
  async (_, found, reason) => {
    using f = recoveryFixture();
    using on = await openPulls(f);
    await on.read(7, found);
    on.pass(60);
    await on.read(7, found);
    expect(waits(f.db)).toEqual([]);
    on.pass(1);
    await on.read(7, passed);
    expect(waits(f.db)).toEqual([[reason, 1, 62]]);
  },
);

test("a red base goes on from its first commit after a long time without a read", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  const later = { ...baseRed, head: sha("d") };
  await reads(on, [baseRed, later]);
  on.pass(60);
  await on.read(7, later);
  on.pass(1);
  await on.read(7, { ...passed, head: sha("d") });
  expect(waits(f.db)).toEqual([["base-red", 1, 63]]);
});

test.each<[string, Found, string]>([
  ["check", pending(), "checks"],
  ["red base", baseRed, "base-red"],
])(
  "a read that can't tell doesn't make a %s known for longer",
  async (_, found, reason) => {
    using f = recoveryFixture();
    using on = await openPulls(f);
    await reads(on, [found, { ...found, mergeable: "UNKNOWN" }]);
    on.pass(2);
    await on.read(7, { ...passed, head: sha("d") });
    expect(waits(f.db)).toEqual([[reason, 1, 3, "cut"]]);
  },
);

test("a read that begins before the last one is too old goes on with its wait, however late it is stored", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(7, baseRed);
  on.pass(2 + 1 / 30);
  const head = sha("d");
  await on.read(7, { ...baseRed, head, tookMs: 2_500 });
  expect(waits(f.db)).toEqual([]);
  on.pass(1);
  await on.read(7, { ...passed, head });
  expect(waits(f.db)).toEqual([["base-red", 1, 4 + 1 / 30]]);
});

test.each<[string, Found, string]>([
  ["check", pending(), "checks"],
  ["red base", baseRed, "base-red"],
])(
  "a clock that steps back doesn't end the wait for a %s",
  async (_, found, reason) => {
    using f = recoveryFixture();
    using on = await openPulls(f);
    on.pass(9);
    await on.read(7, found);
    on.pass(-1 / 12);
    const head = sha("d");
    await on.read(7, { ...found, head });
    expect(waits(f.db)).toEqual([]);
    on.pass(1);
    await on.read(7, { ...passed, head });
    expect(waits(f.db)).toEqual([[reason, 10, 10 + 11 / 12]]);
  },
);

test.each<[string, Found, string]>([
  ["check", pending(), "checks"],
  ["red base", baseRed, "base-red"],
])(
  "a pull that closes ends its wait for a %s also on a read without all pages",
  async (_, found, reason) => {
    using f = recoveryFixture();
    using on = await openPulls(f);
    await reads(on, [
      found,
      { ...found, state: "closed", coverage: "partial" },
    ]);
    expect(waits(f.db)).toEqual([[reason, 1, 2]]);
    expect(
      f.db
        .query("SELECT 1 FROM event_record WHERE family='round-standing-wait'")
        .all(),
    ).toEqual([]);
  },
);

test.each<[string, Found, string]>([
  ["check", pending(), "checks"],
  ["red base", baseRed, "base-red"],
])(
  "a read that can't tell whether the pull is open goes on with its wait for a %s",
  async (_, found, reason) => {
    using f = recoveryFixture();
    using on = await openPulls(f);
    const standing = () =>
      f.db
        .query(
          "SELECT body FROM event_record WHERE family='round-standing-wait'",
        )
        .all();
    await reads(on, [found]);
    const before = standing();
    on.pass(1);
    await reads(on, [{ ...found, state: null, coverage: "partial" }]);
    expect(standing()).toEqual(before);
    on.pass(1);
    await reads(on, [found, passed]);
    expect(waits(f.db)).toEqual([[reason, 1, 4]]);
  },
);

test("a read without all pages leaves the place of a taken-over pull as it is", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  const place = () =>
    f.db
      .query<{ revision: number | bigint; body: string }, []>(
        "SELECT revision,occurred_ms,body FROM event_record WHERE family='repair-place-wait'",
      )
      .all();
  await reads(on, [baseRed]);
  const before = place();
  expect(before.map(({ body }) => JSON.parse(body))).toEqual([
    { reason: "base-red", version: 1 },
  ]);
  // Whatever such a read shows of the checks, it can't tell.
  for (const found of [baseRed, pending(), passed]) {
    on.pass(1);
    await on.read(7, { ...found, coverage: "partial" });
    expect(place()).toEqual(before);
  }
  // The next whole read tells.
  on.pass(1);
  await on.read(7, passed);
  expect(place()).toEqual([]);
});

test("a check that failed outside the change is one wait with one that still runs beside it", async () => {
  using f = recoveryFixture();
  const failed = checkNode("FAILURE");
  const beside = {
    ...checkNode("PENDING", "types", undefined, 13),
    isRequired: true,
  };
  using on = await setupPull(f, { checks: [failed] });
  expect(await on.offer()).toMatchObject(accepted);
  expect(await on.claim()).toMatchObject(accepted);
  const said = (resultKind: "proposal" | "terminal", more: object) =>
    on.hub().recordWorkResult({
      hostId: runner.hostId,
      authorityGeneration: 1,
      nowMs: on.now(),
      id: resultKind,
      result: {
        idempotencyKey: resultKind,
        workId: WORK,
        attempt: 1,
        leaseId: "round-lease-1",
        resultKind,
        evidenceRevision: 1,
        completedAtMs: on.now(),
        ...more,
      } as Parameters<
        ReturnType<typeof on.hub>["recordWorkResult"]
      >[0]["result"],
    });
  expect(
    await said("proposal", { outcome: "proposed", unrelatedChecks: ["gates"] }),
  ).toMatchObject(accepted);
  expect(await said("terminal", { outcome: "completed" })).toMatchObject(
    accepted,
  );
  on.advance(MINUTE);
  const sinceMs = on.now();
  await on.ingest({ checks: [failed] });
  expect(on.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "unrelated-check",
  });
  for (const checks of [
    [failed, beside],
    [failed],
    [failed, beside],
    [checkNode("SUCCESS"), beside],
  ]) {
    on.advance(MINUTE);
    await on.ingest({ checks });
    expect(waits(f.db)).toEqual([]);
  }
  on.advance(MINUTE);
  await on.ingest({});
  expect(waits(f.db)).toEqual([
    ["checks", sinceMs / MINUTE, on.now() / MINUTE],
  ]);
});

test("a check that failed outside the change ends its wait alone too", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(7, baseRed);
  // The same row, as a round leaves it that found the check unrelated.
  f.db.run(
    `UPDATE event_record SET body=json_set(body,'$.reason','unrelated-check')
      WHERE family='round-standing-wait'`,
  );
  on.pass(1);
  await on.read(7, passed);
  expect(waits(f.db)).toEqual([["checks", 1, 2]]);
});

test("a carried wait that can't be read refuses no read and counts as none", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(7, pending());
  for (const wrong of ['"x"', '{"checks":{"sinceMs":-1}}', '{"checks":[]}']) {
    f.db.run(
      `UPDATE event_record SET body=json_set(body,'$.openWaits',json(?))
        WHERE family='pull-readiness'`,
      [wrong],
    );
    on.pass(1);
    await on.read(7, passed);
    expect(waits(f.db)).toEqual([]);
  }
});

test("a read whose time can't be read ends its wait where that is known", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(7, baseRed);
  f.db.run(
    `UPDATE event_record SET body=json_set(body,'$.expiresAtMs','x')
      WHERE family='pull-readiness'`,
  );
  on.pass(1);
  await on.read(7, passed);
  expect(waits(f.db)).toEqual([["base-red", 1, 1, "cut"]]);
});

test("a wait that began before a purge of its repository leaves nothing", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(7, pending());
  on.pass(1);
  expect(
    await on.hub().purgeMeasurements({
      repositoryId: "repository",
      repoId: "owner/repository",
    }),
  ).toMatchObject({ ok: true });
  await on.read(7, passed);
  expect(waits(f.db)).toEqual([]);
  on.pass(1);
  await on.read(7, pending("gates-2"));
  on.pass(1);
  await on.read(7, passed);
  expect(waits(f.db)).toEqual([["checks", 3, 4]]);
});

const ROUND = "pull:forge:repository:7";
const OTHER = "pull:forge:repository:8";
const look = (...waiting: readonly string[]) => ({ waiting, paused: [] });
const pause = (...paused: readonly string[]) => ({ waiting: [], paused });

/** The rows of the waits for a place that stand. */
const standing = (db: Database) =>
  db
    .query<{ entity: string; body: string; occurred_ms: number }, []>(
      "SELECT entity,body,occurred_ms FROM event_record WHERE family='place-wait' ORDER BY entity",
    )
    .all()
    .map(({ entity, body, occurred_ms }) => ({
      entity,
      since: Number(occurred_ms) / MINUTE,
      ...JSON.parse(body),
    }));

/** A due round, whose work can be offered. */
async function dueRound(f: ReturnType<typeof recoveryFixture>) {
  const on = await setupPull(f, { checks: [checkNode("FAILURE")] });
  const minutes = () => on.now() / MINUTE;
  return { on, minutes };
}

test("work that no host has room for keeps one record from the first look to its offer", async () => {
  using f = recoveryFixture();
  const { on, minutes } = await dueRound(f);
  using _on = on;
  const settle = (...waiting: readonly string[]) =>
    on.hub().keepPlaceWaits("rounds", look(...waiting));
  expect(await settle()).toEqual(unchanged);
  const since = minutes();
  expect(await settle(WORK)).toEqual(accepted);
  // A look each minute writes only every five minutes.
  const wrote: boolean[] = [];
  for (let n = 0; n < 6; n += 1) {
    on.advance(MINUTE);
    const answer = await settle(WORK);
    wrote.push(answer.ok && answer.changed);
  }
  expect(wrote).toEqual([false, false, false, false, true, false]);
  await on.reopen();
  // A look that finds other work, or none, ends nothing of this one.
  await on.hub().keepPlaceWaits("followups", look(OTHER));
  expect(await settle()).toEqual(unchanged);
  expect(waits(f.db)).toEqual([]);
  await on.ingest({ checks: [checkNode("FAILURE")] });
  expect(await on.offer()).toMatchObject(accepted);
  expect(kept(f.db)).toEqual([
    {
      p: "work",
      entity: WORK,
      binding: '["repository"]',
      wait: ["place", since, minutes()],
    },
  ]);
  expect(standing(f.db).map(({ entity }) => entity)).toEqual([OTHER]);
});

test("a wait that no loop sees again ends where it was last noted, by the look of any loop", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(7, passed);
  await on.hub().keepPlaceWaits("rounds", look(ROUND));
  on.pass(7);
  expect(await on.hub().keepPlaceWaits("followups", look())).toEqual(unchanged);
  on.pass(1);
  expect(await on.hub().keepPlaceWaits("followups", look())).toEqual(accepted);
  expect(waits(f.db)).toEqual([["place", 1, 1, "cut"]]);
  expect(standing(f.db)).toEqual([]);
});

test("upkeep ends a wait when no loop runs any more", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(7, passed);
  await on.hub().keepPlaceWaits("rounds", look(ROUND));
  const upkeep = async (partition = "work") => {
    for (let n = 0; n < 50; n += 1) {
      const step = await on.hub().maintainMeasurements(partition);
      if (step.ok && !step.changed && !("more" in step)) return;
    }
    throw new Error("upkeep doesn't end");
  };
  on.pass(7);
  await upkeep();
  expect(standing(f.db)).toHaveLength(1);
  on.pass(1);
  // The step of a repository leaves the rows of the work alone.
  await upkeep(pull.partition);
  expect(standing(f.db)).toHaveLength(1);
  await upkeep();
  expect(standing(f.db)).toEqual([]);
  expect(waits(f.db)).toEqual([["place", 1, 1, "cut"]]);
});

test("work that still waits after a time without a look begins anew", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(7, passed);
  await on.hub().keepPlaceWaits("rounds", look(ROUND));
  on.pass(8);
  await on.hub().keepPlaceWaits("rounds", look(ROUND));
  expect(waits(f.db)).toEqual([["place", 1, 1, "cut"]]);
  expect(standing(f.db)).toMatchObject([{ entity: ROUND, since: 9 }]);
});

test("a pause of every machine cuts the wait where it was last noted, and nothing more is kept until the offer", async () => {
  using f = recoveryFixture();
  const { on, minutes } = await dueRound(f);
  using _on = on;
  const settle = (found: PlaceLook) => on.hub().keepPlaceWaits("rounds", found);
  const since = minutes();
  await settle(look(WORK));
  on.advance(5 * MINUTE);
  await settle(look(WORK));
  on.advance(3.5 * MINUTE);
  expect(await settle(pause(WORK))).toEqual(accepted);
  const cut = [["place", since, since + 5, "cut"]];
  expect(waits(f.db)).toEqual(cut);
  // The mark names no time of the pause, only full five minutes.
  const seen = Math.floor(minutes() / 5) * 5;
  expect(standing(f.db)).toEqual([
    {
      entity: WORK,
      since: seen,
      seenMs: seen * MINUTE,
      paused: true,
      repositories: ["repository"],
      version: 1,
    },
  ]);
  expect(await settle(pause(WORK))).toEqual(unchanged);
  // The pause ends while the machine is full, and the Hub starts again.
  await on.reopen();
  for (let n = 0; n < 12; n += 1) {
    on.advance(MINUTE);
    await settle(look(WORK));
  }
  expect(standing(f.db)).toMatchObject([{ entity: WORK, paused: true }]);
  await on.ingest({ checks: [checkNode("FAILURE")] });
  expect(await on.offer()).toMatchObject(accepted);
  expect(waits(f.db)).toEqual(cut);
  expect(standing(f.db)).toEqual([]);
});

test("the mark of a pause outlives a short gap wherever its look falls, and goes without a record in the end", async () => {
  using f = recoveryFixture();
  const { on, minutes } = await dueRound(f);
  using _on = on;
  const settle = (found: PlaceLook) => on.hub().keepPlaceWaits("rounds", found);
  const mark = { entity: WORK, paused: true };
  // One second before the next full five minutes.
  on.advance((5 - (minutes() % 5)) * MINUTE + 299_000);
  await settle(pause(WORK));
  // The pause ends in a short gap, while the machine is full.
  on.advance(122_000);
  await settle(look(WORK));
  expect(standing(f.db)).toMatchObject([mark]);
  // That look was noted at the last full five minutes, 121 seconds before it.
  on.advance(12 * MINUTE - 121_000);
  expect(await on.hub().keepPlaceWaits("followups", look())).toEqual(unchanged);
  expect(standing(f.db)).toMatchObject([mark]);
  on.advance(1);
  expect(await on.hub().keepPlaceWaits("followups", look())).toEqual(accepted);
  expect(standing(f.db)).toEqual([]);
  expect(waits(f.db)).toEqual([]);
});

test("a place wait that can't be read refuses nothing and begins again", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(7, passed);
  await on.hub().keepPlaceWaits("rounds", look(ROUND));
  for (const wrong of ["[", '{"seenMs":"x"}']) {
    f.db.run("UPDATE event_record SET body=? WHERE family='place-wait'", [
      wrong,
    ]);
    on.pass(1);
    expect(await on.hub().keepPlaceWaits("rounds", look(ROUND))).toEqual(
      accepted,
    );
  }
  expect(standing(f.db)).toMatchObject([{ entity: ROUND, since: 3 }]);
  expect(waits(f.db)).toEqual([]);
});

test("a database that can't write the record refuses the read and the look", async () => {
  using f = recoveryFixture();
  using on = await openPulls(f);
  await on.read(7, pending());
  await on.hub().keepPlaceWaits("rounds", look(ROUND));
  f.db.run(
    onPostgres
      ? "ALTER TABLE event_record ADD CONSTRAINT refused CHECK (family<>'ended-wait')"
      : `CREATE TRIGGER refused BEFORE INSERT ON event_record WHEN NEW.family='ended-wait'
          BEGIN SELECT RAISE(ABORT,'refused'); END`,
  );
  const before = f.db.query("SELECT * FROM event_record").all();
  on.pass(8);
  const refused = await Promise.allSettled([
    on.read(7, passed),
    on.hub().keepPlaceWaits("rounds", look()),
  ]);
  for (const answer of refused)
    expect(answer.status === "fulfilled" && answer.value?.ok).toBeFalsy();
  // Both waits still stand, so a later look can end them.
  expect(f.db.query("SELECT * FROM event_record").all()).toEqual(before);
});

test("a note that an offer overtook begins no wait, and one after its attempt does", async () => {
  using f = recoveryFixture();
  const { on, minutes } = await dueRound(f);
  using _on = on;
  const settle = (found: PlaceLook) => on.hub().keepPlaceWaits("rounds", found);
  const since = minutes();
  await settle(look(WORK));
  on.advance(MINUTE);
  await on.ingest({ checks: [checkNode("FAILURE")] });
  expect(await on.offer()).toMatchObject(accepted);
  const ended = [["place", since, since + 1]];
  // The loop looked before the offer, and writes what it found only now.
  for (const late of [look(WORK), pause(WORK)])
    expect(await settle(late)).toEqual(unchanged);
  expect(standing(f.db)).toEqual([]);
  // Other work of the same look is noted.
  expect(await settle(look(WORK, OTHER))).toEqual(accepted);
  expect(standing(f.db)).toMatchObject([{ entity: OTHER }]);
  expect(waits(f.db)).toEqual(ended);
  expect(await on.claim()).toMatchObject({ ok: true });
  expect(await settle(look(WORK))).toEqual(unchanged);
  // The attempt ends, and the work waits again at the next look.
  f.db.run("UPDATE attempt SET terminal='released'");
  expect(await settle(look(WORK))).toEqual(accepted);
  expect(standing(f.db)).toMatchObject([
    { entity: WORK, since: minutes() },
    { entity: OTHER },
  ]);
  expect(waits(f.db)).toEqual(ended);
});

test.each(["declined", "expired"])(
  "an offer that is %s keeps no wait from beginning",
  async (how) => {
    using f = recoveryFixture();
    const { on, minutes } = await dueRound(f);
    using _on = on;
    await on.ingest({ checks: [checkNode("FAILURE")] });
    expect(await on.offer()).toMatchObject(accepted);
    expect(await on.hub().keepPlaceWaits("rounds", look(WORK))).toEqual(
      unchanged,
    );
    if (how === "declined") f.db.run("UPDATE offer SET status='declined'");
    else on.advance(MINUTE);
    expect(await on.hub().keepPlaceWaits("rounds", look(WORK))).toEqual(
      accepted,
    );
    expect(standing(f.db)).toMatchObject([{ entity: WORK, since: minutes() }]);
  },
);

test.each<[string, Found]>([
  ["checks", pending()],
  ["base-red", baseRed],
])(
  "a wait for %s that a read finds over before it began is cut",
  async (reason, found) => {
    using f = recoveryFixture();
    using on = await openPulls(f);
    on.pass(10);
    await on.read(7, found);
    // A clock that steps back ends nothing by itself.
    on.pass(-3);
    await on.read(7, found);
    expect(waits(f.db)).toEqual([]);
    await on.read(7, passed);
    expect(waits(f.db)).toEqual([[reason, 11, 11, "cut"]]);
  },
);

test("a wait for a place that an offer ends before its last note is cut there", async () => {
  using f = recoveryFixture();
  const { on, minutes } = await dueRound(f);
  using _on = on;
  const settle = () => on.hub().keepPlaceWaits("rounds", look(WORK));
  const since = minutes();
  await settle();
  on.advance(5 * MINUTE);
  await settle();
  on.advance(-2 * MINUTE);
  expect(await settle()).toEqual(unchanged);
  await on.ingest({ checks: [checkNode("FAILURE")] });
  expect(await on.offer()).toMatchObject(accepted);
  expect(waits(f.db)).toEqual([["place", since, since + 5, "cut"]]);
});
