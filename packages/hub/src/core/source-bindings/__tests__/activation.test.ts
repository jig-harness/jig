import { describe, expect, test } from "bun:test";
import type { VerifiedBinding } from "../binding.ts";
import { sha256Hex } from "../digest.ts";
import type { GitRefStore } from "../git-ref-store.ts";
import { parseModeRecord } from "../mode-record.ts";
import { isRefusal, type Refusal } from "../refusals.ts";
import type { SourceSubject } from "../subjects.ts";
import {
  BRANCH,
  FORK,
  manualClock,
  REPO,
  REPO_PATH,
  racing,
  refused,
  START_MS,
  seededStore,
  seededTrackerStore,
  service,
  TRACKER,
} from "./fixtures.ts";

/** Two hub instances race to activate `subjects[i]` for `hub-a`, `hub-b`. */
async function race(
  store: GitRefStore,
  subjects: [SourceSubject, SourceSubject],
  secondInstance = "hub-b",
): Promise<(VerifiedBinding | Refusal)[]> {
  const gated = racing(store, 2);
  const clock = manualClock();
  return Promise.all(
    subjects.map((subject, index) =>
      service(gated, clock).activate(subject, {
        instanceId: index === 0 ? "hub-a" : secondInstance,
        unresolvedSends: 0,
      }),
    ),
  );
}

async function expectOneWinner(
  results: (VerifiedBinding | Refusal)[],
  subject: SourceSubject,
  store: GitRefStore,
): Promise<void> {
  const winners = results.filter(
    (result): result is VerifiedBinding => !isRefusal(result),
  );
  const losers = results.filter(isRefusal);
  expect(winners).toHaveLength(1);
  expect(losers).toHaveLength(1);
  const winner = winners[0];
  if (winner?.mode !== "managed") throw new Error("the winner is not managed");
  expect(winner.authorityGeneration).toBe(1);
  expect(losers[0]).toMatchObject({
    status: 409,
    code: "stale-generation",
    reason: expect.stringContaining("lost-activation"),
    observed: {
      mode: "managed",
      pinnedInstanceId: winner.pinnedInstanceId,
      authorityGeneration: 1,
    },
  });
  // A third reader sees the same winner.
  expect(await service(store).verify(subject)).toMatchObject({
    mode: "managed",
    pinnedInstanceId: winner.pinnedInstanceId,
    authorityGeneration: 1,
  });
}

describe("concurrent first activation yields exactly one conditional winner", () => {
  test("two contenders for one repository: one wins, the loser fails closed and observes the winner", async () => {
    const store = await seededStore();
    await expectOneWinner(await race(store, [REPO, REPO]), REPO, store);
  });

  test("contenders for the same instance still have exactly one winner", async () => {
    const store = await seededStore();
    await expectOneWinner(
      await race(store, [REPO, REPO], "hub-a"),
      REPO,
      store,
    );
  });

  test("two contenders for one tracker namespace: one wins, the loser observes the winner", async () => {
    const store = await seededStore();
    expect(await service(store).verify(TRACKER)).toMatchObject(
      refused("tracker-unproven"),
    );
    await expectOneWinner(
      await race(store, [TRACKER, TRACKER]),
      TRACKER,
      store,
    );
  });

  test("contenders for two different subjects both win: a head moved by another subject is not a lost activation", async () => {
    const store = await seededStore();
    const [first, second] = await race(store, [REPO, FORK]);
    expect(first).toMatchObject({ mode: "managed", pinnedInstanceId: "hub-a" });
    expect(second).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-b",
    });
  });

  test("an activation after the race lost is refused as stale and names the current holder", async () => {
    const store = await seededStore();
    await service(store).activate(REPO, {
      instanceId: "hub-a",
      unresolvedSends: 0,
    });
    expect(
      await service(store).activate(REPO, {
        instanceId: "hub-b",
        unresolvedSends: 0,
      }),
    ).toMatchObject({
      status: 409,
      code: "stale-generation",
      reason: expect.stringContaining("already-managed"),
      observed: { mode: "managed", pinnedInstanceId: "hub-a" },
    });
  });
});

describe("activation preconditions", () => {
  test("an unresolved send refuses activation", async () => {
    const store = await seededStore();
    expect(
      await service(store).activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 1,
      }),
    ).toMatchObject(refused("unresolved-send"));
    expect(await service(store).verify(REPO)).toMatchObject({
      mode: "unmanaged",
      proof: "verified-absence",
    });
  });

  test("an unknown count of unresolved sends refuses activation", async () => {
    const store = await seededStore();
    expect(
      await service(store).activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: Number.NaN,
      }),
    ).toMatchObject(refused("unresolved-sends-unknown"));
  });

  test("a requested generation other than the next one is refused as stale", async () => {
    const store = await seededStore();
    expect(
      await service(store).activate(REPO, {
        instanceId: "hub-a",
        authorityGeneration: 2,
        unresolvedSends: 0,
      }),
    ).toMatchObject(refused("generation-mismatch", 409));
  });

  test("an invalid instance ID is refused", async () => {
    const store = await seededStore();
    expect(
      await service(store).activate(REPO, {
        instanceId: "../hub",
        unresolvedSends: 0,
      }),
    ).toMatchObject(refused("invalid-input"));
  });

  test("a clock behind the registry's last record refuses the write", async () => {
    const store = await seededTrackerStore();
    await service(store, manualClock(START_MS + 10_000)).activate(TRACKER, {
      instanceId: "hub-a",
      unresolvedSends: 0,
    });
    const removal = await service(store, manualClock(START_MS + 20_000)).remove(
      TRACKER,
      {
        instanceId: "hub-a",
        expectedGeneration: 1,
        drainedRemoval: {
          authorizedBy: "owner-1",
          drainedAtMs: START_MS + 15_000,
        },
        unresolvedSends: 0,
      },
    );
    expect(removal).toMatchObject({
      mode: "unmanaged",
      authorityGeneration: 2,
    });
    expect(
      await service(store, manualClock(START_MS)).activate(TRACKER, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      }),
    ).toMatchObject(refused("clock-behind-registry"));
  });
});

describe("the record an activation writes", () => {
  test("generation 1 from verified absence, with no prior digest, pinned to the activating instance", async () => {
    const store = await seededStore();
    const clock = manualClock(START_MS + 5);
    expect(
      await service(store, clock).activate(REPO, {
        instanceId: "hub-a",
        unresolvedSends: 0,
      }),
    ).toMatchObject({ mode: "managed", authorityGeneration: 1 });
    const head = (await store.readRef(BRANCH)) as string;
    const text = (await store.readFile(head, REPO_PATH)) as string;
    expect(parseModeRecord(text)).toEqual({
      ok: true,
      value: {
        schemaVersion: 1,
        mode: "managed",
        pinnedInstanceId: "hub-a",
        authorityGeneration: 1,
        updatedAtMs: START_MS + 5,
        priorDigest: null,
      },
    });
  });

  test("re-activation after a drained removal links to the previous version's digest at the next generation", async () => {
    const store = await seededStore();
    const bindings = service(store);
    await bindings.activate(REPO, { instanceId: "hub-a", unresolvedSends: 0 });
    await bindings.remove(REPO, {
      instanceId: "hub-a",
      expectedGeneration: 1,
      drainedRemoval: { authorizedBy: "owner-1", drainedAtMs: START_MS },
      unresolvedSends: 0,
    });
    const removed = (await store.readFile(
      (await store.readRef(BRANCH)) as string,
      REPO_PATH,
    )) as string;
    expect(
      await bindings.activate(REPO, {
        instanceId: "hub-b",
        unresolvedSends: 0,
      }),
    ).toMatchObject({
      mode: "managed",
      pinnedInstanceId: "hub-b",
      authorityGeneration: 3,
    });
    const text = (await store.readFile(
      (await store.readRef(BRANCH)) as string,
      REPO_PATH,
    )) as string;
    const parsed = parseModeRecord(text);
    expect(parsed.ok && parsed.value.priorDigest).toBe(
      await sha256Hex(removed),
    );
  });
});
