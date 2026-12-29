// What the Hub keeps of the readings of its disk and its hosts' accounts, and
// that one event gives one warning, also when the Hub starts again meanwhile.
import { expect, test } from "bun:test";
import type { AccountBudget } from "../../packages/protocol/src/contract/entry.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { READINGS_KEPT_MS } from "../../packages/hub/src/storage/run-out.ts";
import {
  accepted,
  grant,
  host,
  ownerEnrollment,
} from "./hub-storage-fixture.ts";
import {
  type Fixture,
  open,
  recoveryFixture,
} from "./hub-storage-recovery-fixture.ts";

/** Half-hour passes tell as much as those of a Hub and are fewer. */
const PASS = 30 * 60_000;
const PER_HOUR = 2;
const HOUR = PER_HOUR * PASS;
const DAY = 24 * HOUR;
const START = 1_000 * DAY;
const GB = 1_000_000_000;
const leads = { diskMs: DAY, accountMs: 6 * HOUR };

async function watched(f: Fixture) {
  const clock = { ms: START };
  const now = () => clock.ms;
  let hub: RecoveredHubStorage = await open(f, { now });
  /** Give one reading each pass for so many hours. */
  async function pass(
    hours: number,
    freeGb: (hour: number) => number | null,
    tells = true,
  ) {
    const seen: string[] = [];
    for (let step = 0; step < hours * PER_HOUR; step += 1) {
      const free = freeGb(step / PER_HOUR);
      const outcome = await hub.recordRunOut(
        free === null
          ? undefined
          : { freeBytes: Math.round(free * GB), totalBytes: 1_000 * GB },
        leads,
      );
      if (!outcome.ok) throw new Error(outcome.code);
      seen.push(
        ...outcome.untold.map(({ subject, state }) =>
          subject.kind === "disk"
            ? `disk ${state}`
            : `${subject.name} ${subject.window} ${state}`,
        ),
      );
      if (outcome.untold.length && tells)
        expect(await hub.toldOfRunOut(outcome.untold)).toEqual(accepted);
      clock.ms += PASS;
    }
    return seen;
  }
  return {
    clock,
    pass,
    states: () => hub.runOutStates(clock.ms),
    async restart() {
      hub[Symbol.dispose]();
      hub = await open(f, { now, expectedFence: hub.fence });
    },
    hub: () => hub,
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}

test("one event gives one warning, also after a restart, and a new event a new one", async () => {
  using f = recoveryFixture();
  using w = await watched(f);
  expect(await w.pass(8, (hour) => 250 - 10 * hour)).toEqual(["disk open"]);
  const [warned] = w.states();
  expect(warned?.warnedAtMs).toBe(START + 6 * HOUR);
  await w.restart();
  expect(w.states()).toEqual(warned ? [warned] : []);
  expect(await w.pass(2, (hour) => 170 - 10 * hour)).toEqual([]);
  // Somebody makes room, and the same warning ends once.
  expect(await w.pass(8, () => 900)).toEqual(["disk ended"]);
  expect(w.states()[0]?.warnedAtMs).toBeNull();
  await w.restart();
  expect(await w.pass(2, () => 900)).toEqual([]);
  // Hours later it fills again.
  expect(await w.pass(8, (hour) => 900 - 100 * hour)).toEqual(["disk open"]);
});

test("a missing reading ends no warning and is shown as an old one", async () => {
  using f = recoveryFixture();
  using w = await watched(f);
  expect(await w.pass(7, (hour) => 150 - 10 * hour)).toEqual(["disk open"]);
  expect(await w.pass(3, () => null)).toEqual([]);
  const [state] = w.states();
  expect(state?.outlook.state).toBe("old");
  expect(state?.warnedAtMs).not.toBeNull();
});

test("readings go after three weeks, and those of a clock that was ahead at once", async () => {
  using f = recoveryFixture();
  using w = await watched(f);
  const kept = () =>
    f.db
      .query<{ n: number }, []>(
        "SELECT count(*) AS n FROM observation WHERE source='run-out-reading'",
      )
      .get()?.n;
  await w.pass(1, () => 900);
  expect(Number(kept())).toBe(2);
  w.clock.ms += READINGS_KEPT_MS;
  await w.pass(1, () => 900);
  expect(Number(kept())).toBe(2);
  w.clock.ms -= DAY;
  await w.pass(0.5, () => 900);
  expect(Number(kept())).toBe(1);
});

const budget = (
  rest: Partial<AccountBudget>,
  usedPercent: number,
  resetsAtMs: number,
  readAtMs: number,
): AccountBudget => ({
  name: "example one",
  provider: "other",
  shared: false,
  windows: [
    { name: "weekly", usedPercent, resetsAtMs, reservePercent: 20 },
    {
      name: "short",
      usedPercent: null,
      resetsAtMs: null,
      reservePercent: null,
    },
  ],
  readAtMs,
  limitUntilMs: null,
  ...rest,
});

async function enrolled(f: Fixture, w: Awaited<ReturnType<typeof watched>>) {
  const lasting = { ...grant, expiresAtMs: START + 1_000 * DAY };
  ownerEnrollment(f.db, lasting);
  expect(await w.hub().recordDirectoryGrant(lasting)).toEqual(accepted);
  for (const destination of grant.destinations)
    expect(
      await w.hub().applyDirectoryGrant({
        subject: host.hostId,
        revision: grant.revision,
        destination,
      }),
    ).toEqual(accepted);
  let seq = 0;
  return async (accounts: AccountBudget[]) => {
    seq += 1;
    expect(
      await w.hub().recordHostStatus(
        { ...host, nowMs: w.clock.ms },
        {
          kind: "host.status",
          v: 1,
          id: `status-${seq}`,
          payload: {
            hostSampleSeq: seq,
            sampledAtMs: w.clock.ms,
            availableSlots: 1,
            totalSlots: 1,
            activeAttempts: 0,
            degraded: false,
            accountBudgets: accounts,
          },
        },
      ),
    ).toEqual(accepted);
  };
}

test("an account's warning rests on its reserve and ends when its window begins anew", async () => {
  using f = recoveryFixture();
  using w = await watched(f);
  const report = await enrolled(f, w);
  const seen: string[] = [];
  const reset = START + 40 * HOUR;
  for (let step = 0; step < 14 * PER_HOUR; step += 1) {
    // 5 points an hour reach the 80 that the reserve leaves after 16 hours.
    await report([
      budget({}, Math.floor((step * 5) / PER_HOUR), reset, w.clock.ms),
      budget({ name: "calm" }, 10, reset, w.clock.ms),
    ]);
    seen.push(...(await w.pass(1 / PER_HOUR, () => null)));
  }
  expect(seen).toEqual(["example one weekly open"]);
  const calm = w.states().find(({ warnedAtMs }) => warnedAtMs === null);
  expect(calm?.outlook).toMatchObject({
    state: "forecast",
    forecast: { earliestMs: null, latestMs: null },
  });
  // The owner of the account resets it early. No reading gives a forecast yet.
  await report([budget({}, 0, reset + 7 * DAY, w.clock.ms)]);
  expect(await w.pass(1 / PER_HOUR, () => null)).toEqual([
    "example one weekly ended",
  ]);
  expect(
    w.states().filter(({ outlook }) => outlook.state === "too-few"),
  ).toHaveLength(1);
});

test("an account that is not read has no new reading", async () => {
  using f = recoveryFixture();
  using w = await watched(f);
  const report = await enrolled(f, w);
  const readAtMs = w.clock.ms;
  for (let step = 0; step < 4; step += 1) {
    await report([budget({}, 50, START + 40 * HOUR, readAtMs)]);
    await w.pass(1 / PER_HOUR, () => null);
  }
  expect(w.states()).toMatchObject([
    { outlook: { state: "old", last: { atMs: readAtMs, left: 30 } } },
  ]);
});

test("a warning that nobody was told of is given again after a restart", async () => {
  using f = recoveryFixture();
  using w = await watched(f);
  const filling = (hour: number) => 170 - 10 * hour;
  expect(await w.pass(6.5, filling, false)).toEqual(["disk open"]);
  await w.restart();
  expect(await w.pass(0.5, () => 100)).toEqual(["disk open"]);
  await w.restart();
  expect(await w.pass(1, () => 95)).toEqual([]);
});

test("the warnings of a subject that is gone go with its readings", async () => {
  using f = recoveryFixture();
  using w = await watched(f);
  await w.pass(7, (hour) => 150 - 10 * hour);
  w.clock.ms += READINGS_KEPT_MS;
  // The last reading goes, and the warning with it ends.
  expect(await w.pass(0.5, () => null)).toEqual(["disk ended"]);
  w.clock.ms += READINGS_KEPT_MS + PASS;
  await w.pass(0.5, () => null);
  expect(
    f.db
      .query("SELECT count(*) AS n FROM observation WHERE p='directory'")
      .get(),
  ).toEqual({ n: 0 });
});

test("a reset time that only moves ends no warning", async () => {
  using f = recoveryFixture();
  using w = await watched(f);
  const report = await enrolled(f, w);
  const seen: string[] = [];
  for (let step = 0; step < 16 * PER_HOUR; step += 1) {
    // From hour 12 on, the provider names a reset two hours later.
    const reset = START + (step < 12 * PER_HOUR ? 14 : 16) * HOUR + PASS;
    await report([budget({}, step * 2.5 + 10, reset, w.clock.ms)]);
    seen.push(...(await w.pass(1 / PER_HOUR, () => null)));
  }
  expect(seen).toEqual(["example one weekly open"]);
});

test("each host's reading of a shared account counts", async () => {
  using f = recoveryFixture();
  using w = await watched(f);
  const report = await enrolled(f, w);
  const shared = { shared: true };
  const reset = START + 40 * HOUR;
  w.clock.ms += HOUR;
  // Two entries of one report stand for the reports of two hosts.
  await report([
    budget(shared, 20, reset, w.clock.ms - 60_000),
    budget(shared, 10, reset, w.clock.ms - 120_000),
  ]);
  await w.pass(1 / PER_HOUR, () => null);
  expect(
    f.db
      .query(
        "SELECT count(*) AS n FROM observation WHERE source='run-out-reading'",
      )
      .get(),
  ).toEqual({ n: 2 });
});

test("each change that nobody was told of is given, the oldest first", async () => {
  using f = recoveryFixture();
  using w = await watched(f);
  await w.pass(6.5, (hour) => 170 - 10 * hour, false);
  // The room comes back before anybody was told that the disk fills.
  const seen = await w.pass(0.5, () => 900, false);
  expect(seen).toEqual(["disk open", "disk ended"]);
  expect(await w.pass(0.5, () => 900)).toEqual(["disk open", "disk ended"]);
  expect(await w.pass(0.5, () => 900)).toEqual([]);
});
