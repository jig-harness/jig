// Scope: the owner of a recovery probe is replaced while the probe is in flight
// and the one writer is busy. Real recovered storage with the local anchor:
// one case kills the owner's process, the other starts a second coordinator
// beside an owner that still runs.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DELIVERY,
  probeOk,
  TRACKER,
  uniqueRequestId,
} from "../../../packages/hub/src/core/__tests__/harness.ts";
import { createScriptedClock } from "../../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { settleProbe } from "../../../packages/hub/src/core/breaker.ts";
import {
  expireProbeLease,
  type ProbeSend,
} from "../../../packages/hub/src/core/governed-call.ts";
import { blockOf } from "../../../packages/hub/src/adapters/window-budget.ts";
import type {
  AttemptRequest,
  Settlement,
} from "../../../packages/hub/src/core/outbound-budget.ts";
import { expectSpawnKilled } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  grantedUnits,
  registry,
  startOutbound,
} from "../../design/hub-storage-outbound-fixture.ts";
import { recoveryFixture } from "../../design/hub-storage-recovery-fixture.ts";
import {
  ALLOWANCE,
  contend,
  grantViewer,
  holdAndProbe,
  LANES,
  type Note,
  type Process,
  seenByViewer,
  takeWork,
  underLoad,
} from "./probe-load.ts";

/** The protocol gives `lease.renew` this long (OP-HOST-05). */
const RENEWAL_DEADLINE_MS = 2_000;
const CHILD_DEADLINE_MS = 30_000;
/** Renewals that make a load. */
const RENEWALS = 40;

type Fixture = ReturnType<typeof recoveryFixture>;
const keys = [TRACKER, DELIVERY] as const;

const sends = (notes: readonly Note[], key: string) =>
  notes.filter((note) => note.kind === "sent" && note.key === key).length;
const renewals = (notes: readonly Note[]) =>
  notes.filter((note) => note.kind === "renewed");

/** How many nonces the one writer recorded while each renewal waited. One
 * that was never answered waited until the last note. */
function noncesPassed(notes: readonly Note[]) {
  const asked = new Map<number, number>();
  const passed: number[] = [];
  let nonces = 0;
  for (const note of notes)
    if (note.kind === "nonce") nonces += 1;
    else if (note.kind === "renewing") asked.set(note.renewal, nonces);
    else if (note.kind === "renewed") {
      const at = asked.get(note.renewal) ?? assert.fail("an unasked renewal");
      passed.push(nonces - at);
      asked.delete(note.renewal);
    }
  return [...passed, ...[...asked.values()].map((at) => nonces - at)];
}

/** Renewals keep within the protocol's deadline under load. The one writer
 * takes requests in arrival order, and each lane of the load has one nonce in
 * flight at a time, so no more nonces than lanes are recorded while a renewal
 * waits unless the load overtakes it, however slow the host. Each renewal
 * keeps within the deadline in the CPU time its process spent meanwhile, which
 * a stall of the host does not add to, and the median one in wall-clock time. */
function expectTimely(notes: readonly Note[], atLeast = RENEWALS) {
  const took = renewals(notes);
  expect(took.length).toBeGreaterThanOrEqual(atLeast);
  expect(took.filter(({ ok }) => !ok)).toEqual([]);
  expect(Math.max(...noncesPassed(notes))).toBeLessThanOrEqual(LANES);
  expect(Math.max(...took.map(({ cpuMs }) => cpuMs))).toBeLessThan(
    RENEWAL_DEADLINE_MS,
  );
  const times = took.map(({ tookMs }) => tookMs).sort((a, b) => a - b);
  expect(times[Math.floor(times.length / 2)]).toBeLessThan(RENEWAL_DEADLINE_MS);
}

interface StoredBody {
  readonly probeGeneration: number;
  readonly state: {
    readonly kind: string;
    readonly nextProbeAtMs?: number | null;
  };
}

/** Every state the held key was ever in. Each change is a revision, so this is
 * what any reader could have seen at any point. */
function history({ db }: Fixture): readonly StoredBody[] {
  return db
    .query<{ body: string }, [string]>(
      "SELECT body FROM event_record WHERE family='breaker' AND entity=? ORDER BY revision",
    )
    .all(TRACKER)
    .map(({ body }) => JSON.parse(body));
}

/** A permit begins from an open hold and takes the next generation, so no two
 * of one key are ever current together. */
function expectOnePermitAtATime(f: Fixture, permits: number) {
  const states = history(f);
  const granted = states.filter(({ state }) => state.kind === "half-open");
  expect(granted.map(({ probeGeneration }) => probeGeneration)).toEqual(
    Array.from({ length: permits }, (_, at) => at + 1),
  );
  for (const [at, { state }] of states.entries())
    if (state.kind === "half-open")
      expect(states[at - 1]?.state.kind).toBe("open");
}

/** What was granted before the owner was replaced and what it had sent. The
 * rest is charged: one block, and the requests that were on their way out. */
function expectCharged(f: Fixture, notes: readonly Note[]) {
  const grants = Object.fromEntries(
    keys.map((key) => {
      const granted = grantedUnits(f.db, key);
      const unsent = granted - sends(notes, key);
      expect(unsent).toBeGreaterThanOrEqual(0);
      expect(unsent).toBeLessThanOrEqual(blockOf(ALLOWANCE[key]) + 2 * LANES);
      return [key, granted];
    }),
  );
  return grants;
}

/** How much of a key's hour this process can still reserve. */
async function remaining({ budget }: Process, key: (typeof keys)[number]) {
  for (let units = 0; units <= ALLOWANCE[key]; units += 1) {
    const reserved = await budget.reserve({
      key,
      kind: "call",
      cost: 1,
      requestId: uniqueRequestId(),
    });
    if (!reserved.ok) return units;
    await budget.settle(reserved.value.id, { sent: true });
  }
  return assert.fail("the hour has no end");
}

/** Nothing of the hidden hold: the answer is the one of a Hub without any. */
const NO_HOLDS = { complete: true, holds: [] };

/** Let the replacement work through the inherited hold until it closes. */
async function recoverUnderLoad(
  f: Fixture,
  hub: Process,
  clock: ReturnType<typeof createScriptedClock>,
) {
  const notes: Note[] = [];
  const record = (note: Note) => notes.push(note);
  const inherited = await hub.store.read(TRACKER);
  assert(inherited.ok && inherited.value.probe);
  expect(inherited.value).toMatchObject({
    state: "half-open",
    probeGeneration: 1,
  });

  // The dead owner's permit still counts, so nobody else gets one.
  const enough = (count: number) => () => renewals(notes).length >= count;
  await underLoad(hub, record, enough(RENEWALS));
  expect(await expireProbeLease(hub, TRACKER)).toMatchObject({
    value: { reopened: false },
  });
  expect(sends(notes, TRACKER)).toBe(0);
  expect(await seenByViewer(hub)).toEqual(NO_HOLDS);

  // After its end the hold opens again, with a wait of its own.
  await clock.advance(inherited.value.probe.expiresAtMs - clock.wallMs());
  expect(await expireProbeLease(hub, TRACKER)).toMatchObject({
    value: { reopened: true },
  });
  const reopened = await hub.store.read(TRACKER);
  assert(reopened.ok && reopened.value.nextProbeAtMs !== null);
  expect(reopened.value.heldSinceAtMs).toBe(inherited.value.heldSinceAtMs);
  await underLoad(hub, record, enough(2 * RENEWALS));
  expect(sends(notes, TRACKER)).toBe(0);
  expectOnePermitAtATime(f, 1);

  return {
    notes,
    record,
    inherited: inherited.value,
    reopened: reopened.value,
  };
}

/** Let exactly one of many contenders probe, and close the hold. */
async function closeHold(
  f: Fixture,
  hub: Process,
  clock: ReturnType<typeof createScriptedClock>,
  { notes, record, reopened }: Awaited<ReturnType<typeof recoverUnderLoad>>,
) {
  await clock.advance((reopened.nextProbeAtMs ?? 0) - clock.wallMs());
  const outcomes = await Promise.all(
    Array.from({ length: 5 }, () =>
      contend(hub, () => {
        record({ kind: "sent", key: TRACKER });
        return probeOk();
      }),
    ),
  );
  expect(outcomes.filter(({ ok }) => ok)).toEqual([
    { ok: true, value: { sent: true, applied: true, state: "closed" } },
  ]);
  expect(sends(notes, TRACKER)).toBe(1);
  expectOnePermitAtATime(f, 2);
  expectTimely(notes, 2 * RENEWALS);
}

/** What this process sent and can still send is all that was left of the hour. */
async function expectRestOfHour(
  hub: Process,
  notes: readonly Note[],
  grantedBefore: Readonly<Record<string, number>>,
) {
  for (const key of keys)
    expect(sends(notes, key) + (await remaining(hub, key))).toBe(
      ALLOWANCE[key] - (grantedBefore[key] ?? 0),
    );
}

/** Run the owner in a process of its own and kill it under load. */
async function killOwner(f: Fixture, wallMs: number): Promise<readonly Note[]> {
  const file = join(f.dir, "notes.jsonl");
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "probe-owner-child.ts"),
      f.config.databasePath,
      join(f.dir, "anchor.sqlite"),
      file,
      String(wallMs),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const read = (): Note[] =>
    existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .slice(0, -1)
          .map((line) => JSON.parse(line))
      : [];
  const narrowed = () =>
    f.db
      .query(
        `SELECT 1 FROM access_revision WHERE p='work' AND subject LIKE 'viewer:%' AND grant_rev=2`,
      )
      .get() !== null;
  try {
    const deadline = performance.now() + CHILD_DEADLINE_MS;
    while (renewals(read()).length < RENEWALS || !narrowed()) {
      if (child.exitCode !== null || performance.now() > deadline)
        assert.fail(`the owner is not under load: ${await stopped()}`);
      await Bun.sleep(10);
    }
  } finally {
    child.kill("SIGKILL");
  }
  async function stopped() {
    child.kill("SIGKILL");
    return await child.stderr.text();
  }
  await child.exited;
  expectSpawnKilled({
    exitCode: child.signalCode === "SIGKILL" ? null : child.exitCode,
    stdout: await child.stdout.text(),
    stderr: await child.stderr.text(),
  });
  return read();
}

test(
  "a killed owner leaves its probe, its charges and nothing else",
  async () => {
    using f = recoveryFixture();
    const clock = createScriptedClock();
    const notes = await killOwner(f, clock.wallMs());
    expect(notes.filter(({ kind }) => kind === "probing")).toHaveLength(1);
    // The outage and the one probe. The hold kept every other call back.
    expect(sends(notes, TRACKER)).toBe(2);
    expect(sends(notes, DELIVERY)).toBeGreaterThan(RENEWALS);
    expectTimely(notes);
    const grants = expectCharged(f, notes);

    // The dead process got as far as the moment its probe was due.
    const { state } = history(f).at(-1) ?? assert.fail("no hold is stored");
    expect(state).toMatchObject({
      kind: "half-open",
      heldSinceAtMs: clock.wallMs(),
    });
    await clock.advance((state.nextProbeAtMs ?? 0) - clock.wallMs());

    using hub = await startOutbound(f, clock, { perHour: ALLOWANCE });
    const recovery = await recoverUnderLoad(f, hub, clock);

    // Its answer arrives after all, under the permit it had.
    const { probe, recoveryEpoch, probeGeneration } = recovery.inherited;
    assert(probe);
    const registration = registry.get(TRACKER);
    assert(registration);
    const late = await hub.store.transact(TRACKER, (current) => {
      const next = settleProbe(
        current,
        registration,
        { nowMs: clock.wallMs(), sample: clock.sample },
        { key: TRACKER, recoveryEpoch, probeGeneration, ...probe },
        { kind: "success" },
      );
      return { next, answer: next };
    });
    expect(late).toEqual({ ok: true, value: null });

    await closeHold(f, hub, clock, recovery);
    await expectRestOfHour(hub, recovery.notes, grants);
  },
  CHILD_DEADLINE_MS * 2,
);

test("a replaced owner that still runs settles its own cost and nothing else", async () => {
  using f = recoveryFixture();
  const clock = createScriptedClock();
  const notes: Note[] = [];
  const record = (note: Note) => notes.push(note);
  using started = await startOutbound(f, clock, { perHour: ALLOWANCE });
  const settlements: unknown[] = [];
  const probes = new Set<string>();
  const { budget } = started;
  const owner = {
    ...started,
    budget: {
      ...budget,
      async reserve(request: AttemptRequest, signal?: AbortSignal) {
        const reserved = await budget.reserve(request, signal);
        if (reserved.ok && request.kind === "probe")
          probes.add(reserved.value.id);
        return reserved;
      },
      async settle(id: string, settlement: Settlement, signal?: AbortSignal) {
        const settled = await budget.settle(id, settlement, signal);
        if (probes.has(id)) settlements.push({ settlement, settled });
        return settled;
      },
    },
  };
  await takeWork(owner);
  const answer = Promise.withResolvers<ProbeSend>();
  const { settled } = await holdAndProbe(owner, clock, record, answer.promise);
  expect((await seenByViewer(owner)).holds).toMatchObject([
    { scopeId: "tracker-read-a", recovery: { state: "half-open" } },
  ]);
  const load = underLoad(
    owner,
    record,
    () => renewals(notes).length >= RENEWALS,
  );
  await grantViewer(owner, ["repository-b"]);
  expect(await seenByViewer(owner)).toEqual(NO_HOLDS);
  await load;
  expect(sends(notes, TRACKER)).toBe(2);
  expectTimely(notes);
  const grants = expectCharged(f, notes);

  using hub = await startOutbound(f, clock, { perHour: ALLOWANCE });
  settlements.length = 0;
  const before = history(f);
  answer.resolve({ kind: "success" });
  // The owner still settles its one read. It cannot say what became of the hold.
  expect(await settled).toMatchObject({
    ok: false,
    failure: { code: "store-unavailable" },
  });
  expect(settlements).toEqual([
    {
      settlement: { sent: true },
      settled: { ok: true, value: { firstSettlement: true } },
    },
  ]);
  expect(history(f)).toEqual(before);
  expect(grantedUnits(f.db)).toBe(grants[TRACKER] ?? 0);

  const recovery = await recoverUnderLoad(f, hub, clock);
  await closeHold(f, hub, clock, recovery);
  await expectRestOfHour(hub, recovery.notes, grants);
});
