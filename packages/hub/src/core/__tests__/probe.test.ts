import { describe, expect, test } from "bun:test";
import type { BreakerRecord } from "../breaker.ts";
import type { BreakerStore, Decision } from "../breaker-store.ts";
import { startDeadline } from "../clock.ts";
import {
  type ProbeSend,
  expireProbeLease,
  governedCall,
  recoverKey,
  runProbe,
} from "../governed-call.ts";
import {
  DELIVERY,
  TRACKER,
  controlledSend,
  createHarness,
  probeOk,
  probeRequest,
  uniqueRequestId,
  unreachableExhausted,
} from "./harness.ts";

type Harness = ReturnType<typeof createHarness>;

/** Hold the tracker open with a delay of 10 s and return how far the wall clock is from the due time. */
async function holdOpen(harness: Harness): Promise<void> {
  harness.clock.queueSamples(0.999999);
  await governedCall(harness, {
    key: TRACKER,
    cost: 1,
    requestId: uniqueRequestId("call-attempt"),
    deadline: startDeadline(harness.clock, { allowancesMs: [30_000] }),
    send: () => Promise.resolve(unreachableExhausted),
  });
}

async function recordOf(harness: Harness) {
  const read = await harness.store.read(TRACKER);
  if (!read.ok) throw new Error("the store must answer");
  return read.value;
}

async function dueProbe(harness: Harness) {
  await holdOpen(harness);
  await harness.clock.advance(10_000);
}

const code = (result: { ok: boolean; failure?: { code: string } }) =>
  result.ok ? "ok" : (result.failure?.code ?? "");

describe("probe admission", () => {
  test("is refused before it is due, charging nothing", async () => {
    const harness = createHarness();
    await holdOpen(harness);
    const result = await runProbe(harness, probeRequest({ send: probeOk }));
    expect(code(result)).toBe("probe-not-due");
    expect(
      harness.budget.ledger().filter((entry) => entry.kind === "probe"),
    ).toHaveLength(0);
  });

  test("concurrent admission reopens an expired lease once and waits out its backoff", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const old = controlledSend<ProbeSend>();
    const expired = runProbe(harness, probeRequest({ send: old.send }));
    await harness.clock.advance(0);
    const held = await recordOf(harness);
    await harness.clock.advance(15_000);
    await expired;
    old.release({ kind: "success" });

    const draws = harness.clock.samplesTaken();
    harness.clock.queueSamples(0.999999);
    const contend = () => runProbe(harness, probeRequest({ send: probeOk }));
    expect((await Promise.all([contend(), contend()])).map(code)).toEqual([
      "probe-not-due",
      "probe-not-due",
    ]);
    const reopened = await recordOf(harness);
    expect(reopened).toMatchObject({
      state: "open",
      probe: null,
      heldSinceAtMs: held.heldSinceAtMs,
      failures: held.failures,
      nextProbeAtMs: harness.clock.wallMs() + 10_000,
      revision: held.revision + 1,
    });
    expect(await expireProbeLease(harness, TRACKER)).toEqual({
      ok: true,
      value: { reopened: false },
    });
    expect(harness.clock.samplesTaken()).toBe(draws + 1);
    await harness.clock.advance(9_999);
    expect(code(await contend())).toBe("probe-not-due");
    await harness.clock.advance(1);
    const results = await Promise.all([contend(), contend()]);
    expect(results.map(code).sort()).toEqual(["ok", "probe-not-open"]);
    expect(await recordOf(harness)).toMatchObject({
      state: "closed",
      probeGeneration: held.probeGeneration + 1,
    });
  });

  test("is refused on a closed key", async () => {
    const harness = createHarness();
    expect(code(await runProbe(harness, probeRequest({ send: probeOk })))).toBe(
      "probe-not-open",
    );
  });

  test("is refused for a key with no safe check", async () => {
    const harness = createHarness();
    const result = await runProbe(
      harness,
      probeRequest({ key: DELIVERY, send: probeOk }),
    );
    expect(code(result)).toBe("no-safe-check");
  });

  test("is refused on untrusted time and keeps the hold", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    harness.clock.stepWall(3_600_000);
    let sends = 0;
    const result = await runProbe(
      harness,
      probeRequest({
        send: () => {
          sends += 1;
          return probeOk();
        },
      }),
    );
    expect(code(result)).toBe("time-untrusted");
    expect(sends).toBe(0);
    expect((await recordOf(harness)).state).toBe("open");
  });

  test("a spent budget blocks the probe, keeps the hold and moves the due time to the reset", async () => {
    const harness = createHarness({
      capacity: 1,
      resetAtMs: 1_765_900_000_000 + 600_000,
    });
    await dueProbe(harness);
    const before = await recordOf(harness);
    let sends = 0;
    const result = await runProbe(
      harness,
      probeRequest({
        send: () => {
          sends += 1;
          return probeOk();
        },
      }),
    );
    expect(code(result)).toBe("budget-exhausted");
    expect(sends).toBe(0);
    const after = await recordOf(harness);
    expect(after).toMatchObject({
      state: "open",
      heldSinceAtMs: before.heldSinceAtMs,
      probeGeneration: 0,
    });
    expect(after.nextProbeAtMs).toBe(1_765_900_000_000 + 600_000);
    expect(harness.budget.charged()).toBe(1);
  });
});

describe("one permit per probe", () => {
  test("a granted probe enters half-open with one owner, its fence and a bounded expiry", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const slow = controlledSend<ProbeSend>();
    const running = runProbe(harness, probeRequest({ send: slow.send }));
    await harness.clock.advance(0);
    const record = await recordOf(harness);
    expect(record).toMatchObject({
      state: "half-open",
      probeGeneration: 1,
      recoveryEpoch: 1,
      probe: {
        owner: "owner-a",
        coordinatorFence: 7,
        expiresAtMs: harness.clock.wallMs() + 15_000,
      },
    });
    // An ordinary call meanwhile is refused unsent with the permit's remaining time.
    const refused = await governedCall(harness, {
      key: TRACKER,
      cost: 1,
      requestId: uniqueRequestId("call-attempt"),
      deadline: startDeadline(harness.clock, { allowancesMs: [30_000] }),
      send: () => Promise.reject(new Error("must not send")),
    });
    expect(refused.ok ? "" : refused.failure).toMatchObject({
      requests: 0,
      held: true,
      waitMs: 15_000,
    });
    slow.release({ kind: "success" });
    await running;
  });

  test("two contenders for one due probe send once, and the loser is refunded", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const first = controlledSend<ProbeSend>();
    const second = controlledSend<ProbeSend>();
    const a = runProbe(
      harness,
      probeRequest({ owner: "owner-a", send: first.send }),
    );
    const b = runProbe(
      harness,
      probeRequest({ owner: "owner-b", send: second.send }),
    );
    await harness.clock.advance(0);
    first.release({ kind: "success" });
    const results = await Promise.all([a, b]);
    expect(results.map(code).sort()).toEqual(["ok", "probe-not-open"]);
    expect(first.sends() + second.sends()).toBe(1);
    expect(
      harness.budget
        .ledger()
        .filter((entry) => entry.kind === "probe")
        .map((entry) => entry.state)
        .sort(),
    ).toEqual(["refunded", "sent"]);
  });

  test("a current validated success closes the hold, resets the backoff and keeps the generation", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const result = await runProbe(harness, probeRequest({ send: probeOk }));
    expect(result.ok && result.value).toEqual({
      sent: true,
      applied: true,
      state: "closed",
    });
    expect(await recordOf(harness)).toMatchObject({
      state: "closed",
      cause: null,
      heldSinceAtMs: null,
      failures: 0,
      nextProbeAtMs: null,
      probeGeneration: 1,
      probe: null,
    });
  });

  test("the probe sends exactly once and never retries, whatever happens", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    let sends = 0;
    await runProbe(
      harness,
      probeRequest({
        send: () => {
          sends += 1;
          return Promise.resolve<ProbeSend>({
            kind: "remote-failure",
            cause: "unreachable",
          });
        },
      }),
    );
    expect(sends).toBe(1);
  });

  test("an exhausted remote failure reopens with a fresh delay, the original hold age and a larger backoff", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const heldSince = (await recordOf(harness)).heldSinceAtMs;
    harness.clock.queueSamples(0.999999);
    await runProbe(
      harness,
      probeRequest({
        send: () =>
          Promise.resolve({ kind: "remote-failure", cause: "server-fault" }),
      }),
    );
    expect(await recordOf(harness)).toMatchObject({
      state: "open",
      cause: "server-fault",
      heldSinceAtMs: heldSince,
      failures: 2,
      nextProbeAtMs: harness.clock.wallMs() + 20_000,
      probe: null,
    });
  });

  test("a cancelled probe reopens without increasing the backoff", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    await runProbe(
      harness,
      probeRequest({ send: () => Promise.resolve({ kind: "cancelled" }) }),
    );
    expect(await recordOf(harness)).toMatchObject({
      state: "open",
      failures: 1,
    });
  });

  test("a permanent refusal, an invalid check or a defect stops automatic probes", async () => {
    for (const send of [
      () => Promise.resolve<ProbeSend>({ kind: "stopped" }),
      () => Promise.reject<ProbeSend>(new Error("private detail")),
    ]) {
      const harness = createHarness();
      await dueProbe(harness);
      await runProbe(harness, probeRequest({ send }));
      expect(await recordOf(harness)).toMatchObject({
        state: "operator",
        nextProbeAtMs: null,
      });
      await harness.clock.advance(3_600_000);
      expect(
        code(await runProbe(harness, probeRequest({ send: probeOk }))),
      ).toBe("probe-not-open");
    }
  });

  test("a lost coordinator fence stops the probe before it sends and refunds it", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    let sends = 0;
    const result = await runProbe(
      harness,
      probeRequest({
        currentFence: () => 8,
        send: () => {
          sends += 1;
          return probeOk();
        },
      }),
    );
    expect(sends).toBe(0);
    expect(result.ok && result.value.sent).toBe(false);
    // The old coordinator lost authority, so its settlement cannot change the
    // breaker; the permit waits for its lease to expire and the scheduler.
    expect((await recordOf(harness)).state).toBe("half-open");
    expect(
      harness.budget.ledger().filter((entry) => entry.kind === "probe")[0]
        ?.state,
    ).toBe("refunded");
    await harness.clock.advance(15_000);
    await expireProbeLease(harness, TRACKER);
    expect((await recordOf(harness)).state).toBe("open");
  });

  test("a leader that loses its fence while the probe is in flight cannot close the hold", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    let current = 7;
    const slow = controlledSend<ProbeSend>();
    const running = runProbe(
      harness,
      probeRequest({ currentFence: () => current, send: slow.send }),
    );
    await harness.clock.advance(0);
    current = 8;
    slow.release({ kind: "success" });
    const result = await running;
    expect(result.ok && result.value).toMatchObject({
      sent: true,
      applied: false,
      state: "half-open",
    });
    expect((await recordOf(harness)).state).not.toBe("closed");
    expect(
      harness.budget.ledger().filter((entry) => entry.kind === "probe")[0]
        ?.state,
    ).toBe("sent");
  });
});

describe("a stale probe", () => {
  test("a superseded generation settles its cost once and cannot close the breaker", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const old = controlledSend<ProbeSend>();
    const stale = runProbe(
      harness,
      probeRequest({ owner: "owner-a", send: old.send }),
    );
    await harness.clock.advance(0);
    await harness.clock.advance(15_000);
    expect((await expireProbeLease(harness, TRACKER)).ok).toBe(true);
    expect((await recordOf(harness)).state).toBe("open");
    // The reopened hold waits out a fresh delay; then a second probe takes generation 2.
    await harness.clock.advance(20_000);
    const current = controlledSend<ProbeSend>();
    const fresh = runProbe(
      harness,
      probeRequest({ owner: "owner-b", send: current.send }),
    );
    await harness.clock.advance(0);
    expect(await recordOf(harness)).toMatchObject({
      state: "half-open",
      probeGeneration: 2,
    });

    old.release({ kind: "success" });
    const staleResult = await stale;
    expect(staleResult.ok && staleResult.value).toMatchObject({
      applied: false,
      state: "half-open",
    });
    expect((await recordOf(harness)).probe?.owner).toBe("owner-b");
    const probes = harness.budget
      .ledger()
      .filter((entry) => entry.kind === "probe");
    expect(probes.map((entry) => entry.state)).toEqual(["sent", "reserved"]);
    expect(harness.budget.charged() - 1).toBe(2);
    // Settling the old reservation again changes nothing.
    const again = await harness.budget.settle(probes[0]?.id ?? "", {
      sent: true,
    });
    expect(again.ok && again.value.firstSettlement).toBe(false);
    expect(harness.budget.charged() - 1).toBe(2);

    current.release({ kind: "success" });
    expect((await fresh).ok && (await recordOf(harness)).state).toBe("closed");
  });

  test("a success after the lease expired cannot close the breaker", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const late = controlledSend<ProbeSend>();
    const running = runProbe(harness, probeRequest({ send: late.send }));
    await harness.clock.advance(0);
    await harness.clock.advance(15_000);
    late.release({ kind: "success" });
    const result = await running;
    expect(result.ok && result.value).toMatchObject({ applied: false });
    expect((await recordOf(harness)).state).not.toBe("closed");
    expect(
      harness.budget.ledger().filter((entry) => entry.kind === "probe")[0]
        ?.state,
    ).toBe("sent");
    expect((await expireProbeLease(harness, TRACKER)).ok).toBe(true);
    expect((await recordOf(harness)).state).toBe("open");
  });

  test("a success from an earlier recovery epoch cannot close the breaker", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const old = controlledSend<ProbeSend>();
    const running = runProbe(harness, probeRequest({ send: old.send }));
    await harness.clock.advance(0);
    const recovered = await recoverKey(harness, TRACKER, 2);
    expect(recovered.ok && recovered.value.advanced).toBe(true);
    old.release({ kind: "success" });
    const result = await running;
    expect(result.ok && result.value).toMatchObject({
      applied: false,
      state: "open",
    });
    expect(await recordOf(harness)).toMatchObject({
      state: "open",
      recoveryEpoch: 2,
    });
    expect(
      harness.budget.ledger().filter((entry) => entry.kind === "probe")[0]
        ?.state,
    ).toBe("sent");
  });

  test("a wall clock stepped forward past the lease makes the success stale", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const slow = controlledSend<ProbeSend>();
    const running = runProbe(harness, probeRequest({ send: slow.send }));
    await harness.clock.advance(0);
    await harness.clock.advance(1_000);
    harness.clock.stepWall(600_000);
    slow.release({ kind: "success" });
    expect((await running).ok && (await recordOf(harness)).state).not.toBe(
      "closed",
    );
  });

  test("a wall clock stepped back cannot extend the probe past its elapsed lease", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    let seen = Number.NaN;
    const slow = controlledSend<ProbeSend>();
    const running = runProbe(
      harness,
      probeRequest({
        send: (input) => {
          seen = input.deadline.remainingMs();
          return slow.send();
        },
      }),
    );
    await harness.clock.advance(0);
    expect(seen).toBe(15_000);
    harness.clock.stepWall(-3_600_000);
    await harness.clock.advance(16_000);
    slow.release({ kind: "success" });
    const result = await running;
    // The stored lease looks live on the stepped-back wall clock, but the call ran past its elapsed bound.
    expect(result.ok && result.value.state).toBe("open");
  });

  test("a probe cancelled in flight reopens without increasing the backoff, whatever the check reports", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const controller = new AbortController();
    await runProbe(
      harness,
      probeRequest({
        signal: controller.signal,
        send: () => {
          controller.abort();
          return Promise.resolve({
            kind: "remote-failure",
            cause: "unreachable",
          });
        },
      }),
    );
    expect(await recordOf(harness)).toMatchObject({
      state: "open",
      failures: 1,
    });
  });

  test("cancelling the probe reopens the hold", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const controller = new AbortController();
    const slow = controlledSend<ProbeSend>();
    const running = runProbe(
      harness,
      probeRequest({ signal: controller.signal, send: slow.send }),
    );
    await harness.clock.advance(0);
    controller.abort();
    slow.release({ kind: "success" });
    expect((await running).ok && (await recordOf(harness)).state).toBe("open");
  });
});

describe("bounded probe waits", () => {
  test("untrusted time at the serialized permit decision refuses the probe and refunds it", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const base = harness.store;
    let stepped = false;
    const store: BreakerStore = {
      ...base,
      async read(key, signal) {
        const read = await base.read(key, signal);
        if (!stepped) {
          stepped = true;
          harness.clock.stepWall(3_600_000);
        }
        return read;
      },
    };
    let sends = 0;
    const result = await runProbe(
      { ...harness, store },
      probeRequest({
        send: () => {
          sends += 1;
          return probeOk();
        },
      }),
    );
    expect(code(result)).toBe("time-untrusted");
    expect(sends).toBe(0);
    expect((await recordOf(harness)).state).toBe("open");
    expect(harness.budget.charged()).toBe(1);
  });

  test("untrusted time before the handoff stops the probe and leaves the hold unclosed", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    let sends = 0;
    let checks = 0;
    const result = await runProbe(
      harness,
      probeRequest({
        currentFence: () => {
          checks += 1;
          if (checks === 1) harness.clock.stepWall(3_600_000);
          return 7;
        },
        send: () => {
          sends += 1;
          return probeOk();
        },
      }),
    );
    expect(sends).toBe(0);
    expect(result.ok && result.value.sent).toBe(false);
    expect((await recordOf(harness)).state).not.toBe("closed");
    expect(
      harness.budget.ledger().filter((entry) => entry.kind === "probe")[0]
        ?.state,
    ).toBe("refunded");
  });

  test("the probe's elapsed lease counts the permit transaction's response delay", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const base = harness.store;
    const gate = Promise.withResolvers<void>();
    let intercepted = false;
    const store: BreakerStore = {
      ...base,
      async transact<Answer>(
        key: string,
        decide: (current: BreakerRecord) => Decision<Answer>,
        signal?: AbortSignal,
      ) {
        const answer = await base.transact(key, decide, signal);
        if (!intercepted) {
          intercepted = true;
          await gate.promise;
        }
        return answer;
      },
    };
    const slow = controlledSend<ProbeSend>();
    const running = runProbe(
      { ...harness, store },
      probeRequest({ send: slow.send }),
    );
    await harness.clock.advance(0);
    // The transaction's response arrives 500 ms later, the wall clock steps
    // back 500 ms (inside the accepted skew), and the probe then runs on.
    await harness.clock.advance(500);
    harness.clock.stepWall(-500);
    gate.resolve();
    await harness.clock.advance(0);
    // 14.5 s remain on the 15 s lease; a success at 15 s total is past it.
    await harness.clock.advance(14_500);
    slow.release({ kind: "success" });
    const result = await running;
    expect(result.ok && result.value).toMatchObject({
      sent: true,
      state: "open",
    });
    expect((await recordOf(harness)).state).toBe("open");
  });

  test("a failed probe settlement is reported with its reservation for reconciliation", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const budget = {
      ...harness.budget,
      settle: () =>
        Promise.resolve({
          ok: false as const,
          failure: { code: "budget-unavailable" as const },
        }),
    };
    const result = await runProbe(
      { ...harness, budget },
      probeRequest({ send: probeOk }),
    );
    expect(result.ok && result.value).toMatchObject({
      sent: true,
      applied: true,
      state: "closed",
      reconciliation: {
        code: "budget-unavailable",
        reservationId: "reservation-2",
        sent: true,
      },
    });
  });

  test("a transport that ignores the probe deadline cannot hold its reservation", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const hangs = new Promise<ProbeSend>(() => undefined);
    const running = runProbe(harness, probeRequest({ send: () => hangs }));
    await harness.clock.advance(0);
    await harness.clock.advance(15_000);
    const result = await running;
    expect(result.ok && result.value).toMatchObject({
      sent: true,
      applied: false,
      state: "half-open",
    });
    expect(
      harness.budget.ledger().filter((entry) => entry.kind === "probe")[0]
        ?.state,
    ).toBe("sent");
  });
});

describe("restart and recovery", () => {
  test("an inherited probe is reopened with a new wait past its lease and prior due time", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const first = controlledSend<ProbeSend>();
    void runProbe(harness, probeRequest({ send: first.send }));
    await harness.clock.advance(0);
    const granted = await recordOf(harness);
    harness.clock.queueSamples(0);
    await recoverKey(harness, TRACKER, 2);
    const reopened = await recordOf(harness);
    expect(reopened).toMatchObject({
      state: "open",
      recoveryEpoch: 2,
      probeGeneration: 1,
      probe: null,
    });
    expect(reopened.nextProbeAtMs).toBeGreaterThanOrEqual(
      granted.probe?.expiresAtMs ?? Number.MAX_SAFE_INTEGER,
    );
    // A probe in the new epoch never reuses the generation.
    await harness.clock.advance(20_000);
    await runProbe(
      harness,
      probeRequest({ send: () => Promise.resolve({ kind: "cancelled" }) }),
    );
    expect((await recordOf(harness)).probeGeneration).toBe(2);
    first.release({ kind: "success" });
  });

  test("a restart that does not advance the epoch changes nothing", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const before = await recordOf(harness);
    const result = await recoverKey(harness, TRACKER, 1);
    expect(result.ok && result.value.advanced).toBe(false);
    expect(await recordOf(harness)).toEqual(before);
  });

  test("a hold persists across a restart without drawing a new delay", async () => {
    const harness = createHarness();
    await holdOpen(harness);
    const drawn = harness.clock.samplesTaken();
    const before = await recordOf(harness);
    await recoverKey(harness, TRACKER, 2);
    expect(harness.clock.samplesTaken()).toBe(drawn);
    expect(await recordOf(harness)).toMatchObject({
      nextProbeAtMs: before.nextProbeAtMs,
      state: "open",
    });
  });

  test("an unregistered key is refused", async () => {
    const harness = createHarness();
    expect(code(await recoverKey(harness, "unknown", 2))).toBe(
      "key-unregistered",
    );
    expect(code(await expireProbeLease(harness, "unknown"))).toBe(
      "key-unregistered",
    );
    expect(
      code(
        await runProbe(
          harness,
          probeRequest({ key: "unknown", send: probeOk }),
        ),
      ),
    ).toBe("key-unregistered");
  });

  test("expireProbeLease and recoverKey return store-unavailable when the store throws", async () => {
    for (const fail of [
      () => {
        throw new Error("sqlite busy");
      },
      () => Promise.reject(new Error("sqlite locked")),
    ]) {
      const harness = createHarness();
      const store: BreakerStore = {
        ...harness.store,
        transact: () => fail(),
      };
      const deps = { ...harness, store };
      expect(code(await expireProbeLease(deps, TRACKER))).toBe(
        "store-unavailable",
      );
      expect(code(await recoverKey(deps, TRACKER, 2))).toBe(
        "store-unavailable",
      );
    }
  });

  test("expireProbeLease and recoverKey bound a never-answering store by deadline and cancellation", async () => {
    const harness = createHarness();
    const signals: (AbortSignal | undefined)[] = [];
    const store: BreakerStore = {
      ...harness.store,
      transact(_key, _decide, signal) {
        signals.push(signal);
        return new Promise(() => undefined);
      },
    };
    const deps = { ...harness, store };

    const expiring = expireProbeLease(deps, TRACKER);
    await harness.clock.advance(15_000);
    expect(code(await expiring)).toBe("deadline-passed");
    expect(signals[0]?.aborted).toBe(true);
    expect(harness.clock.pendingSleeps()).toBe(0);

    const recovering = recoverKey(
      deps,
      TRACKER,
      2,
      startDeadline(harness.clock, { allowancesMs: [2_000] }),
    );
    await harness.clock.advance(2_000);
    expect(code(await recovering)).toBe("deadline-passed");
    expect(signals[1]?.aborted).toBe(true);
    expect(harness.clock.pendingSleeps()).toBe(0);

    const controller = new AbortController();
    const cancelled = expireProbeLease(
      deps,
      TRACKER,
      startDeadline(harness.clock, {
        allowancesMs: [10_000],
        signal: controller.signal,
      }),
    );
    await harness.clock.advance(0);
    controller.abort();
    expect(code(await cancelled)).toBe("cancelled");
    expect(signals[2]?.aborted).toBe(true);
    expect(harness.clock.pendingSleeps()).toBe(0);
  });

  test("a scheduler transaction that decides after its wait ended writes nothing", async () => {
    const harness = createHarness();
    let decideLate: (() => unknown) | undefined;
    const store: BreakerStore = {
      ...harness.store,
      transact(key, decide) {
        decideLate = () =>
          harness.store.transact(key, (current) => {
            const decision = decide(current);
            expect(decision.next).toBeNull();
            return decision;
          });
        return new Promise(() => undefined);
      },
    };
    const recovering = recoverKey({ ...harness, store }, TRACKER, 2);
    await harness.clock.advance(15_000);
    expect(code(await recovering)).toBe("deadline-passed");
    if (decideLate === undefined) throw new Error("no transaction was started");
    await decideLate();
    // The same move still has its work to do: the late decision stored nothing.
    expect(await recoverKey(harness, TRACKER, 2)).toMatchObject({
      value: { advanced: true },
    });
  });
});

describe("a probe decision at settlement", () => {
  test("a success is not applied after the elapsed lease expires during settlement", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const base = harness.budget;
    const gate = Promise.withResolvers<void>();
    let intercepted = false;
    const budget = {
      ...base,
      async settle(...args: Parameters<typeof base.settle>) {
        const answer = await base.settle(...args);
        if (!intercepted) {
          intercepted = true;
          await gate.promise;
        }
        return answer;
      },
    };
    const running = runProbe(
      { ...harness, budget },
      probeRequest({ send: probeOk }),
    );
    await harness.clock.advance(0);
    await harness.clock.advance(14_500);
    harness.clock.stepWall(-900);
    await harness.clock.advance(500);
    gate.resolve();
    const result = await running;
    expect(result.ok && result.value.state).toBe("open");
    expect((await recordOf(harness)).state).toBe("open");
  });

  test("a success is not applied on untrusted time at settlement", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const base = harness.budget;
    let stepped = false;
    const budget = {
      ...base,
      async settle(...args: Parameters<typeof base.settle>) {
        const answer = await base.settle(...args);
        if (!stepped) {
          stepped = true;
          harness.clock.stepWall(-3_600_000);
        }
        return answer;
      },
    };
    const result = await runProbe(
      { ...harness, budget },
      probeRequest({ send: probeOk }),
    );
    expect(result.ok && result.value.state).toBe("open");
    expect((await recordOf(harness)).state).toBe("open");
  });

  test("a success is not applied when the caller cancels during settlement", async () => {
    const harness = createHarness();
    await dueProbe(harness);
    const base = harness.budget;
    const controller = new AbortController();
    let cancelled = false;
    const budget = {
      ...base,
      async settle(...args: Parameters<typeof base.settle>) {
        const answer = await base.settle(...args);
        if (!cancelled) {
          cancelled = true;
          controller.abort();
        }
        return answer;
      },
    };
    const result = await runProbe(
      { ...harness, budget },
      probeRequest({ signal: controller.signal, send: probeOk }),
    );
    expect(result.ok && result.value.state).toBe("open");
    expect((await recordOf(harness)).state).toBe("open");
  });
});
