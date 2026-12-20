// Scope: the circuit breaker's holds and the hourly outbound budget on the
// Hub's recovered storage: what a restart, a lost commit and a restore keep,
// and what a paused writer, an aborted call or a damaged record refuse.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  controlledSend,
  DELIVERY,
  probeOk,
  probeRequest,
  TRACKER,
  uniqueRequestId,
  unreachableExhausted,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { startDeadline } from "../../packages/hub/src/core/clock.ts";
import {
  expireProbeLease,
  type GovernedDependencies,
  governedCall,
  type ProbeSend,
  runProbe,
  type SendResult,
} from "../../packages/hub/src/core/governed-call.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import {
  HubStorageError,
  type RecoveredHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import {
  governedBy,
  BLOCK,
  grantedUnits,
  PER_HOUR,
  registry,
  startOutbound,
} from "./hub-storage-outbound-fixture.ts";
import { heldLog, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const HOUR_MS = 3_600_000;

type Fixture = ReturnType<typeof recoveryFixture>;

function call(
  deps: GovernedDependencies,
  send: () => Promise<SendResult<string>> = async () => ({
    kind: "success",
    value: "read",
  }),
) {
  return governedCall(deps, {
    key: TRACKER,
    cost: 1,
    requestId: uniqueRequestId(),
    deadline: startDeadline(deps.clock, { allowancesMs: [10_000] }),
    send,
  });
}

const openHold = (deps: GovernedDependencies) =>
  call(deps, async () => unreachableExhausted);

async function record(deps: GovernedDependencies) {
  const read = await deps.store.read(TRACKER);
  assert(read.ok);
  return read.value;
}

async function reserve(deps: GovernedDependencies, cost = 1) {
  return deps.budget.reserve({
    key: TRACKER,
    kind: "call",
    cost,
    requestId: uniqueRequestId(),
  });
}

/** Reserve one request at a time until the budget refuses. */
async function spendAll(deps: GovernedDependencies) {
  for (let spent = 0; spent <= 2 * PER_HOUR; spent += 1) {
    const reserved = await reserve(deps);
    if (!reserved.ok) return { spent, failure: reserved.failure };
    await deps.budget.settle(reserved.value.id, { sent: true });
  }
  return assert.fail("the hour has no end");
}

const entries = (f: Fixture, family: string) =>
  f.db
    .query<{ revision: number; body: string }, [string]>(
      "SELECT revision,body FROM event_record WHERE p='work' AND family=? ORDER BY revision",
    )
    .all(family);

/** Decisions of the work partition so far, each one an entry of the log. */
const logged = ({ hub }: Awaited<ReturnType<typeof startOutbound>>) =>
  hub.partitionHead("work")?.sequence ?? 0;

/** A log whose next append lands although its answer is lost, as when the
 * process ends between the append and its own commit. */
function losingLog({ anchor }: Fixture) {
  let lose = false;
  const log: HostedRecoveryLog = {
    ...anchor,
    async append(entry) {
      const landed = await anchor.append(entry);
      return lose ? { ok: false, code: "unavailable" } : landed;
    },
  };
  return {
    log,
    loseNext: () => {
      lose = true;
    },
  };
}

test("an open hold survives a restart with its cause, age and due time", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const first = await startOutbound(f, clock);
  expect(await openHold(first)).toMatchObject({
    ok: false,
    failure: { code: "unreachable" },
  });
  const held = await record(first);
  expect(held).toMatchObject({ state: "open", revision: 1, failures: 1 });
  first[Symbol.dispose]();

  await clock.advance(1_000);
  using second = await startOutbound(f, clock);
  expect(await record(second)).toEqual(held);
  const { send, sends } = controlledSend<SendResult<string>>();
  expect(await call(second, send)).toMatchObject({
    ok: false,
    failure: {
      code: "unreachable",
      held: true,
      requests: 0,
      waitMs: (held.nextProbeAtMs ?? 0) - clock.wallMs(),
    },
  });
  expect(sends()).toBe(0);
});

test("a source whose check could not be made is checked again after a restart", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const first = await startOutbound(f, clock);
  await openHold(first);
  const { nextProbeAtMs, heldSinceAtMs } = await record(first);
  await clock.advance((nextProbeAtMs ?? 0) - clock.wallMs());
  const broken = probeRequest({
    send: async () => {
      throw new Error("the token file is missing");
    },
  });
  expect(await runProbe(first, broken)).toMatchObject({
    value: { applied: true, state: "operator" },
  });
  // The process that met the defect checks no more by itself.
  await clock.advance(HOUR_MS);
  expect(await runProbe(first, broken)).toMatchObject({
    failure: { code: "probe-not-open" },
  });
  first[Symbol.dispose]();

  // A person put the file back and started the Hub again.
  using second = await startOutbound(f, clock);
  const due = await record(second);
  expect(due).toMatchObject({ state: "open", failures: 1, heldSinceAtMs });
  expect(await call(second)).toMatchObject({ failure: { held: true } });
  await clock.advance((due.nextProbeAtMs ?? 0) - clock.wallMs());
  expect(
    await runProbe(second, probeRequest({ send: probeOk, owner: "owner-b" })),
  ).toMatchObject({ value: { applied: true, state: "closed" } });
  expect(await call(second)).toMatchObject({ ok: true });
});

test("the registered body holds one state and nothing of the registration", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  using hub = await startOutbound(f, clock);
  await openHold(hub);
  const { nextProbeAtMs = null, heldSinceAtMs } = await record(hub);
  expect(entries(f, "breaker").map(({ body }) => JSON.parse(body))).toEqual([
    {
      version: 1,
      recoveryEpoch: 0,
      probeGeneration: 0,
      backoffStep: 1,
      state: {
        kind: "open",
        cause: "unreachable",
        heldSinceAtMs,
        nextProbeAtMs,
        probe: null,
      },
    },
  ]);
});

test("a hold whose local commit was lost returns from the log", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const { log, loseNext } = losingLog(f);
  const first = await startOutbound(f, clock, { log });
  expect((await call(first)).ok).toBe(true);
  loseNext();
  // The call met the outage, and its process cannot say that it was recorded.
  expect(await openHold(first)).toMatchObject({
    ok: false,
    failure: { code: "store-unavailable", requests: 1 },
  });
  expect(entries(f, "breaker")).toEqual([]);
  first[Symbol.dispose]();

  using second = await startOutbound(f, clock);
  expect(await record(second)).toMatchObject({
    state: "open",
    cause: "unreachable",
    heldSinceAtMs: clock.wallMs(),
  });
});

test("a block whose local commit was lost stays charged", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const { log, loseNext } = losingLog(f);
  const first = await startOutbound(f, clock, { log });
  loseNext();
  expect(await reserve(first)).toMatchObject({
    ok: false,
    failure: { code: "budget-unavailable" },
  });
  expect(grantedUnits(f.db)).toBe(0);
  first[Symbol.dispose]();
  using second = await startOutbound(f, clock);
  expect(grantedUnits(f.db)).toBe(BLOCK);
  expect((await spendAll(second)).spent).toBe(PER_HOUR - BLOCK);
});

test("a restore from a backup older than the hold keeps the hold and the charge", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const backup = join(f.dir, "backup.sqlite");
  const first = await startOutbound(f, clock);
  f.db.query("VACUUM INTO ?").run(backup);
  await openHold(first);
  const held = await record(first);
  first[Symbol.dispose]();

  await clock.advance(1_000);
  using second = await startOutbound(f, clock, {
    databasePath: backup,
    reason: "restore",
  });
  expect(second.hub.fence.recoveryEpoch).toBe(1);
  // The first answer already belongs to the new epoch.
  expect(await record(second)).toEqual({
    ...held,
    recoveryEpoch: 1,
    revision: held.revision + 1,
  });
  expect(await call(second)).toMatchObject({
    ok: false,
    failure: { held: true, requests: 0 },
  });
  expect((await spendAll(second)).spent).toBe(PER_HOUR - BLOCK);
});

test("a restore reopens an inherited probe, and its late success changes nothing", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const backup = join(f.dir, "backup.sqlite");
  const first = await startOutbound(f, clock);
  await openHold(first);
  const { nextProbeAtMs, heldSinceAtMs } = await record(first);
  await clock.advance((nextProbeAtMs ?? 0) - clock.wallMs());
  const { send, release, sends } = controlledSend<ProbeSend>();
  const probing = runProbe(first, probeRequest({ send }));
  while (sends() === 0) await Promise.resolve();
  const { probe } = await record(first);
  f.db.query("VACUUM INTO ?").run(backup);

  using second = await startOutbound(f, clock, {
    databasePath: backup,
    reason: "restore",
  });
  const moved = await record(second);
  expect(moved).toMatchObject({
    state: "open",
    recoveryEpoch: 1,
    probeGeneration: 1,
    heldSinceAtMs,
  });
  // The lease may still be in use, so the next probe waits for its end.
  expect(moved.nextProbeAtMs).toBeGreaterThanOrEqual(probe?.expiresAtMs ?? 0);
  release({ kind: "success" });
  expect(await probing).toMatchObject({
    ok: false,
    failure: { code: "store-unavailable" },
  });
  expect(await record(second)).toEqual(moved);
  first[Symbol.dispose]();
});

test("a restart waits out an inherited probe and then opens the hold again", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const first = await startOutbound(f, clock);
  await openHold(first);
  const { nextProbeAtMs, heldSinceAtMs } = await record(first);
  await clock.advance((nextProbeAtMs ?? 0) - clock.wallMs());
  const { send, sends } = controlledSend<ProbeSend>();
  void runProbe(first, probeRequest({ send }));
  while (sends() === 0) await Promise.resolve();
  first[Symbol.dispose]();

  using second = await startOutbound(f, clock);
  const inherited = await record(second);
  expect(inherited).toMatchObject({
    state: "half-open",
    recoveryEpoch: 0,
    probe: { owner: "owner-a" },
  });
  const again = probeRequest({ send: probeOk, owner: "owner-b" });
  expect(await expireProbeLease(second, TRACKER)).toMatchObject({
    value: { reopened: false },
  });
  expect(await runProbe(second, again)).toMatchObject({
    failure: { code: "probe-not-open" },
  });
  await clock.advance((inherited.probe?.expiresAtMs ?? 0) - clock.wallMs());
  expect(await expireProbeLease(second, TRACKER)).toMatchObject({
    value: { reopened: true },
  });
  const reopened = await record(second);
  expect(reopened).toMatchObject({ state: "open", heldSinceAtMs });
  expect(await runProbe(second, again)).toMatchObject({
    failure: { code: "probe-not-due" },
  });
  await clock.advance((reopened.nextProbeAtMs ?? 0) - clock.wallMs());
  expect(await runProbe(second, again)).toMatchObject({
    ok: true,
    value: { applied: true, state: "closed" },
  });
  expect(await record(second)).toMatchObject({ probeGeneration: 2 });
});

test("a fenced process answers that its store is unavailable and never throws", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  using first = await startOutbound(f, clock);
  expect((await call(first)).ok).toBe(true);
  using second = await startOutbound(f, clock);
  // It finds out at its next decision, and then answers nothing more.
  expect(await openHold(first)).toMatchObject({
    failure: { code: "store-unavailable" },
  });
  expect(await first.store.read(TRACKER)).toMatchObject({
    failure: { code: "store-unavailable" },
  });
  expect(await call(first)).toMatchObject({
    failure: { code: "store-unavailable", requests: 0 },
  });
  expect(await reserve(first, BLOCK + 1)).toMatchObject({
    failure: { code: "budget-unavailable" },
  });
  expect(await record(second)).toMatchObject({ state: "closed" });
});

test("a decision whose caller gave up while it waited appends nothing", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const { log, hold } = heldLog(f);
  using hub = await startOutbound(f, clock, { log });
  expect((await call(hub)).ok).toBe(true);
  const before = logged(hub);
  const held = hold();
  const ahead = hub.hub.recordWorkControl({
    action: "hold",
    requestId: "ahead",
    actor: "operator",
    revision: 1,
    target: "unrelated",
  });
  await held.arrived;
  const gaveUp = new AbortController();
  const waiting = hub.store.transact(
    TRACKER,
    (current) => ({
      next: { ...current, probeGeneration: 9 },
      answer: "decided",
    }),
    gaveUp.signal,
  );
  const block = hub.budget.reserve(
    { key: TRACKER, kind: "call", cost: BLOCK, requestId: uniqueRequestId() },
    gaveUp.signal,
  );
  await Promise.resolve();
  gaveUp.abort();
  held.release();
  expect(await ahead).toMatchObject({ ok: true });
  expect(await waiting).toMatchObject({
    failure: { code: "store-unavailable" },
  });
  expect(await block).toMatchObject({
    failure: { code: "budget-unavailable" },
  });
  expect(logged(hub)).toBe(before + 1);
  expect(await record(hub)).toMatchObject({ probeGeneration: 0 });
});

test.each([
  ["no JSON", "{"],
  ["an unknown version", '{"version":2}'],
  [
    "no state",
    '{"backoffStep":0,"probeGeneration":0,"recoveryEpoch":0,"version":1}',
  ],
  [
    "a hold without a due time",
    '{"backoffStep":1,"probeGeneration":0,"recoveryEpoch":0,"state":{"cause":"unreachable","heldSinceAtMs":1,"kind":"open"},"version":1}',
  ],
  [
    "a later recovery epoch",
    '{"backoffStep":0,"probeGeneration":0,"recoveryEpoch":9,"state":{"kind":"closed"},"version":1}',
  ],
])("a record with %s blocks its key and is reported once", async (_, body) => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const faults: string[][] = [];
  using hub = await startOutbound(f, clock, {
    onFault: (...fault) => faults.push(fault),
  });
  // An earlier revision is sound and closed. It must not stand in.
  f.db.run(
    `INSERT INTO event_record VALUES ('work','breaker',?1,1,?2,1,?3),('work','breaker',?1,2,?2,1,?4)`,
    [
      TRACKER,
      registry.get(TRACKER)?.destination ?? "",
      '{"backoffStep":0,"probeGeneration":0,"recoveryEpoch":0,"state":{"kind":"closed"},"version":1}',
      body,
    ],
  );
  const { send, sends } = controlledSend<SendResult<string>>();
  for (let attempt = 0; attempt < 2; attempt += 1)
    expect(await call(hub, send)).toMatchObject({
      failure: { code: "store-unavailable", requests: 0 },
    });
  expect(sends()).toBe(0);
  expect(faults).toEqual([[TRACKER, "invalid-database"]]);
  expect((await hub.store.read(DELIVERY)).ok).toBe(true);
});

test("a database that fails blocks the key and is reported once", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  using hub = await startOutbound(f, clock);
  const faults: string[][] = [];
  const broken = () => {
    throw new HubStorageError("storage-error", "disk I/O error");
  };
  const storage: RecoveredHubStorage = Object.create(hub.hub, {
    breakerRecord: { value: broken },
    grantOutbound: { value: broken },
  });
  const governed = governedBy(storage, clock, {
    onFault: (...fault) => faults.push(fault),
  });
  for (let attempt = 0; attempt < 2; attempt += 1)
    expect(await governed.store.read(TRACKER)).toMatchObject({
      failure: { code: "store-unavailable" },
    });
  expect(faults).toEqual([[TRACKER, "storage-error"]]);
});

test("a key that names another destination does not take over the record", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  using hub = await startOutbound(f, clock);
  await openHold(hub);
  f.db.run("UPDATE event_record SET binding='https://elsewhere.example/'");
  expect(await hub.store.read(TRACKER)).toMatchObject({
    failure: { code: "store-unavailable" },
  });
  expect(await reserve(hub, BLOCK + 1)).toMatchObject({
    failure: { code: "budget-unavailable" },
  });
});

test("an hour's requests take few decisions and never exceed their number", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  using hub = await startOutbound(f, clock);
  const before = logged(hub);
  const { spent, failure } = await spendAll(hub);
  expect(spent).toBe(PER_HOUR);
  expect(logged(hub)).toBe(before + PER_HOUR / BLOCK);
  expect(failure).toEqual({
    code: "budget-exhausted",
    resetAtMs: (Math.floor(clock.wallMs() / HOUR_MS) + 1) * HOUR_MS,
  });
  // One row per key, however many grants there were.
  expect(entries(f, "outbound-budget")).toHaveLength(1);
  await clock.advance(HOUR_MS);
  expect((await spendAll(hub)).spent).toBe(PER_HOUR);
});

test.each([
  [0, 0],
  [1, 1],
  [3, 3],
  [21, 11],
])("an allowance of %i requests takes %i decisions", async (perHour, taken) => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  using hub = await startOutbound(f, clock, {
    perHour: { [TRACKER]: perHour },
  });
  const before = logged(hub);
  expect((await spendAll(hub)).spent).toBe(perHour);
  expect(logged(hub)).toBe(before + taken);
});

test("a restart costs at most one block, and restarts never add requests", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  let sent = 0;
  for (let run = 0; run < 3; run += 1) {
    using hub = await startOutbound(f, clock);
    for (let request = 0; request < BLOCK + 1; request += 1)
      expect((await call(hub)).ok).toBe(true);
    sent += BLOCK + 1;
    expect(grantedUnits(f.db)).toBe((run + 1) * 2 * BLOCK);
  }
  using last = await startOutbound(f, clock);
  const rest = (await spendAll(last)).spent;
  // Each of the three runs left four requests of its second block.
  expect(sent + rest).toBe(PER_HOUR - 3 * (BLOCK - 1));
});

test("callers that come together share one block", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  using hub = await startOutbound(f, clock);
  const before = logged(hub);
  const reserved = await Promise.all(
    Array.from({ length: BLOCK }, () => reserve(hub)),
  );
  expect(reserved.every(({ ok }) => ok)).toBe(true);
  expect(logged(hub)).toBe(before + 1);
});

test("a request that was not sent goes back to its block", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  using hub = await startOutbound(f, clock, { perHour: { [TRACKER]: 1 } });
  const first = await reserve(hub);
  assert(first.ok);
  expect((await reserve(hub)).ok).toBe(false);
  await hub.budget.settle(first.value.id, { sent: false });
  expect((await spendAll(hub)).spent).toBe(1);
});

test("a clock that went back over a restart opens no hour again", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const first = await startOutbound(f, clock);
  expect((await reserve(first)).ok).toBe(true);
  first[Symbol.dispose]();
  const opened = Math.floor(clock.wallMs() / HOUR_MS) * HOUR_MS;
  clock.stepWall(-HOUR_MS);
  using second = await startOutbound(f, clock);
  expect(await reserve(second)).toEqual({
    ok: false,
    failure: { code: "budget-exhausted", resetAtMs: opened },
  });
  expect(grantedUnits(f.db)).toBe(BLOCK);
});

/** A clock that was wrong by this much for one run of the Hub. */
const FAR_MS = 365 * 24 * HOUR_MS;

test("a budget from a clock far ahead is free again after a restart", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  clock.stepWall(FAR_MS);
  const first = await startOutbound(f, clock);
  expect((await spendAll(first)).spent).toBe(PER_HOUR);
  first[Symbol.dispose]();
  clock.stepWall(-FAR_MS);
  for (const spent of [PER_HOUR, 0]) {
    using hub = await startOutbound(f, clock);
    expect((await spendAll(hub)).spent).toBe(spent);
  }
});

test("a budget from a clock far ahead is free again once the time is trusted", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  clock.stepWall(FAR_MS);
  using hub = await startOutbound(f, clock);
  expect((await spendAll(hub)).spent).toBe(PER_HOUR);
  clock.stepWall(-FAR_MS);
  expect((await spendAll(hub)).spent).toBe(0);
  await clock.advance(HOUR_MS);
  expect((await spendAll(hub)).spent).toBe(PER_HOUR);
});

test.each(["open", "half-open"])(
  "a hold left %s by a clock far ahead is checked again after a restart",
  async (state) => {
    using f = recoveryFixture();
    const clock = createScriptedClock();
    clock.stepWall(FAR_MS);
    const first = await startOutbound(f, clock);
    await openHold(first);
    if (state === "half-open") {
      const { nextProbeAtMs } = await record(first);
      await clock.advance((nextProbeAtMs ?? 0) - clock.wallMs());
      const { send, sends } = controlledSend<ProbeSend>();
      void runProbe(first, probeRequest({ send }));
      while (sends() === 0) await Promise.resolve();
    }
    expect(await record(first)).toMatchObject({ state });
    first[Symbol.dispose]();
    clock.stepWall(-FAR_MS);

    using second = await startOutbound(f, clock);
    const due = await record(second);
    expect(due).toMatchObject({ state: "open", heldSinceAtMs: clock.wallMs() });
    expect((due.nextProbeAtMs ?? 0) - clock.wallMs()).toBeLessThan(60_000);
    await clock.advance((due.nextProbeAtMs ?? 0) - clock.wallMs());
    expect(
      await runProbe(second, probeRequest({ send: probeOk, owner: "owner-b" })),
    ).toMatchObject({ value: { applied: true, state: "closed" } });
    expect(await call(second)).toMatchObject({ ok: true });
  },
);
