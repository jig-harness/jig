// Scope: the daily spend cap of a metered account in Hub storage. Two hosts
// launch; what they start, finish, report or never start decides whether the
// next launch of the day fits.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { recoveryFixture, runner } from "./hub-storage-recovery-fixture.ts";
import { DAY, HOUR, NOON } from "./hub-measurement-fixture.ts";

import {
  other,
  hosts,
  capsOf,
  metered,
  cappedHub,
  refused,
  REACHED,
  reached,
  admitted,
} from "./hub-account-launch-fixture.ts";

test("two hosts share one daily total, and runs under way go on", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f);
  const running = [];
  for (const host of [runner, other, runner, other])
    running.push(await m.start(host));
  // Four runs at $2.50 may use the whole $10.
  for (const host of hosts)
    expect((await m.ask(host)).reply).toEqual(reached(600_000));
  const [first] = running;
  assert(first);
  await m.exit(first);
  // It used $0.50, so $2 of its ceiling is free again: not enough for a run.
  await m.report(first, { input: 100_000, output: 100_000 });
  expect((await m.ask(other)).reply).toEqual(reached(600_000));
});

test("a whole price replaces the ceiling of its run and makes room", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(5.3));
  const first = await m.start();
  await m.start(other);
  expect((await m.ask()).reply).toEqual(reached(600_000));
  // 1M cached reads at $0.10 with cache writes of $0.20: nothing like $2.50.
  await m.report(first, { cacheRead: 1_000_000, cacheWrite: 100_000 });
  await m.exit(first);
  const rows = f.db
    .query<{ body: string }, []>(
      "SELECT body FROM event_record WHERE family='launch-spend' ORDER BY entity",
    )
    .all();
  expect(JSON.parse(rows[0]?.body ?? "")).toMatchObject({
    runs: {
      "run-issue:tracker:1:1": {
        micros: 300_000,
        whole: true,
      },
    },
  });
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("usage that is partial or has no price counts at the ceiling or above it", async () => {
  for (const [tokens, options, next] of [
    [{ input: 1_000 }, { coverage: "partial" }, admitted],
    [{ input: 1_000 }, { model: "model-b" }, admitted],
    // $3 of a partial report is above the ceiling and leaves $2 of $5.
    [{ input: 3_000_000 }, { coverage: "partial" }, reached(12 * HOUR)],
  ] as const) {
    using f = recoveryFixture();
    using m = await cappedHub(f, capsOf(5));
    const run = await m.start();
    await m.report(run, tokens, options);
    await m.exit(run);
    expect((await m.ask(other)).reply).toMatchObject(next);
    if (next === admitted)
      expect((await m.ask(other)).reply).toMatchObject({ ok: false });
  }
});

test("a repeated, smaller or later report never adds to a run or takes from it", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(4.9));
  const run = await m.start();
  await m.report(run, { input: 2_400_000 }, { key: "one" });
  await m.report(run, { input: 2_400_000 }, { key: "two" });
  await m.report(run, { input: 1 }, { key: "three", coverage: "partial" });
  await m.exit(run);
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("a report of tokens that the complete one lacks leaves the run at its ceiling", async () => {
  // In either order, and also when a model without a price adds the tokens.
  for (const [tokens, more] of [
    [{ input: 200_000 }, { coverage: "partial" }],
    [{ input: 200_000 }, { model: "model-b" }],
    // As many tokens, but not the same ones.
    [{ input: 100_000 }, { model: "model-b", coverage: "partial" }],
    [{ output: 25_000 }, { coverage: "partial" }],
    // The same tokens again from another start or event are other usage.
    [{ input: 100_000 }, { startedAtMs: NOON - 1 }],
    [{ input: 100_000 }, { sourceEventId: "b", coverage: "partial" }],
  ] as const)
    for (const isFirst of [true, false]) {
      using f = recoveryFixture();
      using m = await cappedHub(f, capsOf(4.9));
      const run = await m.start();
      const whole = () => m.report(run, { input: 100_000 }, { key: "whole" });
      if (!isFirst) await whole();
      await m.report(run, tokens, { ...more, key: "more" });
      if (isFirst) await whole();
      await m.exit(run);
      expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
    }
});

test("a launch that nothing settled counts however old it is", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(2.5));
  const run = await m.start();
  m.clock.ms += 30 * DAY;
  expect((await m.ask()).reply).toEqual(reached(600_000));
  // The day it ends pays for it as well.
  await m.exit(run);
  expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
  m.clock.ms += DAY;
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("a cap that is set while agents run counts them", async () => {
  using f = recoveryFixture();
  const caps = new Map(capsOf(7.4));
  const cap = caps.get("Cedar");
  assert(cap);
  caps.clear();
  using m = await cappedHub(f, caps);
  const plain = { runner: "sample", account: "Cedar" };
  const [reported, ended, running] = [
    await m.start(runner, plain),
    await m.start(other, plain),
    await m.start(runner, plain),
  ];
  assert(reported && ended && running);
  await m.exit(ended);
  caps.set("Cedar", cap);
  // $0.10 is known of the first, and the other two count at $2.50 each.
  await m.report(reported, { input: 100_000 });
  await m.exit(reported);
  expect((await m.ask()).reply).toEqual(reached(600_000));
  await m.report(running, { input: 2_300_000 });
  await m.exit(running);
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("reports that each know another kind of tokens add up", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(17.4));
  const run = await m.start();
  const partial = { coverage: "partial" } as const;
  await m.report(run, { input: 3_000_000 }, { ...partial, key: "one" });
  await m.report(run, { output: 3_000_000 }, { ...partial, key: "two" });
  await m.exit(run);
  // $3 and $12 of $17.40 leave no room for $2.50.
  expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
});

test("reports of two starts of one run add up", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(7.4));
  const run = await m.start();
  await m.report(run, { input: 2_500_000 }, { key: "one" });
  await m.report(run, { input: 2_500_000 }, { key: "two", startedAtMs: 1 });
  await m.exit(run);
  // $5 of $7.40 leave no room for $2.50.
  expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
});

test("a launch that a fence or the operator ended counts on that day", async () => {
  for (const [status, evidence, terminal] of [
    ["confirmed-absent", "absenceEvidence", "terminalExitObservedAtMs"],
    ["operator-resolved", "operatorDecision", "resolvedAtMs"],
  ] as const) {
    using f = recoveryFixture();
    using m = await cappedHub(f, capsOf(2.5));
    const run = await m.start();
    m.clock.ms += 2 * DAY;
    f.db.query("UPDATE effect SET status=?,evidence=? WHERE reservation=?").run(
      status,
      JSON.stringify({
        [evidence]: {
          kind: "runtime-fence",
          decision: "applied",
          [terminal]: m.clock.ms,
        },
      }),
      run.id,
    );
    expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
    m.clock.ms += DAY;
    expect((await m.ask()).reply).toMatchObject(admitted);
  }
});

test("a cap that is set after a run of many days ended today counts it", async () => {
  using f = recoveryFixture();
  const caps = new Map(capsOf(2.5));
  const cap = caps.get("Cedar");
  assert(cap);
  caps.clear();
  using m = await cappedHub(f, caps);
  const run = await m.start(runner, { runner: "sample", account: "Cedar" });
  m.clock.ms += 3 * DAY;
  await m.exit(run);
  caps.set("Cedar", cap);
  expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
});

test("an overrun counts in full and waits for the account's next day", async () => {
  using f = recoveryFixture();
  // 12:00 UTC is 13:00 in Amsterdam, whose day ends an hour before UTC's.
  using m = await cappedHub(f, capsOf(10, 2.5, "Europe/Amsterdam"));
  const run = await m.start();
  await m.report(run, { input: 9_000_000 });
  await m.exit(run);
  expect((await m.ask()).reply).toEqual(reached(11 * HOUR));
  m.clock.ms += 11 * HOUR - 1;
  expect((await m.ask()).reply).toEqual(reached(1));
  m.clock.ms += 1;
  expect((await m.ask(other)).reply).toMatchObject(admitted);
});

test("a run that goes on past midnight counts on both days", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(2.5));
  const run = await m.start();
  m.clock.ms += DAY;
  expect((await m.ask()).reply).toEqual(reached(600_000));
  await m.exit(run);
  expect((await m.ask()).reply).toEqual(reached(12 * HOUR));
  m.clock.ms += DAY;
  expect((await m.ask()).reply).toMatchObject(admitted);
});

test("a launch that never started gives its ceiling back", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(2.5));
  const { reply } = await m.ask();
  expect(reply).toMatchObject(admitted);
  expect((await m.ask(other)).reply).toEqual(reached(600_000));
  // The reservation lives a minute, and no worker can start on it after that.
  m.clock.ms += 60_000;
  expect((await m.ask(other)).reply).toMatchObject(admitted);
});

test("the same request again takes no second share of the day", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(5));
  const { request, reply } = await m.ask();
  expect(reply).toMatchObject(admitted);
  expect(await m.hub.reserveEffect(request)).toMatchObject({
    ok: true,
    changed: false,
  });
  expect((await m.ask(other)).reply).toMatchObject(admitted);
});

test("a metered launch needs a cap for its account and a price for its model", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f);
  const noCap = refused(
    "The Hub has no spend cap for this metered account",
    HOUR,
  );
  const { account: _, ...unnamed } = metered;
  expect((await m.ask(runner, { ...metered, account: "Birch" })).reply).toEqual(
    noCap,
  );
  expect((await m.ask(runner, unnamed)).reply).toEqual(noCap);
  expect((await m.ask(runner, metered, "model-b")).reply).toEqual(
    refused("The account's spend cap has no price for this model", HOUR),
  );
});

test("a Hub without caps, or an account paid by plan, launches as before", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, new Map());
  for (const route of [
    null,
    { runner: "sample" },
    { runner: "sample", account: "Cedar" },
  ])
    expect((await m.ask(runner, route)).reply).toMatchObject(admitted);
  expect(
    f.db.query("SELECT 1 FROM event_record WHERE family='launch-spend'").all(),
  ).toEqual([]);
});

test("a pickup that the cap kept from starting gets its try back", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(2.5));
  await m.start();
  const { base, reply } = await m.ask(other);
  expect(reply).toEqual(reached(600_000));
  expect(
    await m.hub.releaseLease({
      ...base,
      idempotencyKey: "release",
      reason: "runner-budget-exhausted",
    }),
  ).toMatchObject({ ok: true });
  expect(
    f.db
      .query("SELECT remaining FROM work_order WHERE work_id=?")
      .get(base.workId),
  ).toEqual({ remaining: 1 });
});

test("an old backup neither forgets nor repeats what the day already spent", async () => {
  using f = recoveryFixture();
  using m = await cappedHub(f, capsOf(10));
  // Two copies of one moment, since the first restore writes to its own.
  const [backup, sameBackup] = ["first", "second"].map((name) => {
    const path = join(f.dir, `backup-${name}.sqlite`);
    f.db.query("VACUUM INTO ?").run(path);
    return path;
  });
  assert(backup && sameBackup);
  const reported = await m.start();
  await m.report(reported, { input: 5_000_000 });
  await m.exit(reported);
  // Without a report a run counts at its ceiling of $2.50.
  await m.exit(await m.start(other));

  await m.restore(backup);
  // Of $10, $7.50 is spent. Forgetting a run, or only the price of the first,
  // would let two more start, and counting either twice would let none.
  await m.exit(await m.start());
  expect((await m.ask(other)).reply).toMatchObject({ reason: REACHED });

  await m.restore(sameBackup);
  expect((await m.ask(other)).reply).toMatchObject({ reason: REACHED });
  // The next day starts with nothing spent.
  m.clock.ms = NOON + DAY;
  expect((await m.ask(other)).reply).toMatchObject(admitted);
});
