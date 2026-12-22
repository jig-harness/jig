import { describe, expect, test } from "bun:test";
import { isHubCircuitBreakers } from "@jig/protocol/contract";
import type { BreakerStore } from "../breaker-store.ts";
import { startDeadline } from "../clock.ts";
import {
  type ProbeSend,
  expireProbeLease,
  governedCall,
  recoverKey,
  runProbe,
} from "../governed-call.ts";
import { projectHolds } from "../health-holds.ts";
import { applyOperatorConfiguration } from "../operator-config.ts";
import { failed } from "../outcome.ts";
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

/** Exhaust a call on the key without a safe check: it goes straight to `operator`. */
async function holdForOperator(harness: Harness): Promise<void> {
  await governedCall(harness, {
    key: DELIVERY,
    cost: 1,
    requestId: uniqueRequestId("call-attempt"),
    deadline: startDeadline(harness.clock, { allowancesMs: [30_000] }),
    send: () => Promise.resolve(unreachableExhausted),
  });
}

async function recordOf(harness: Harness, key = DELIVERY) {
  const read = await harness.store.read(key);
  if (!read.ok) throw new Error("the store must answer");
  return read.value;
}

/** Register the delivery key's safe check and repair its hold; the harness then runs with that registry. */
async function configure(harness: Harness): Promise<Harness> {
  const applied = await applyOperatorConfiguration(harness, [
    { key: DELIVERY, safeCheck: true, repair: true },
  ]);
  if (!applied.ok) throw new Error("the configuration must apply");
  expect(applied.value.repaired).toEqual([DELIVERY]);
  return { ...harness, registry: applied.value.registry };
}

const probes = (harness: Harness) =>
  harness.budget.ledger().filter((entry) => entry.kind === "probe");

describe("the operator path out of an operator hold", () => {
  test("a hold stays in operator until a safe check is configured", async () => {
    const harness = createHarness();
    await holdForOperator(harness);
    expect(await recordOf(harness)).toMatchObject({ state: "operator" });
    const refused = await runProbe(
      harness,
      probeRequest({ key: DELIVERY, send: probeOk }),
    );
    expect(refused.ok).toBe(false);
    expect((await recordOf(harness)).state).toBe("operator");
    expect(probes(harness)).toHaveLength(0);
  });

  test("a validated safe check's one probe closes the hold", async () => {
    const harness = createHarness();
    await holdForOperator(harness);
    const before = await recordOf(harness);
    const configured = await configure(harness);
    expect(await recordOf(harness)).toMatchObject({
      state: "open",
      heldSinceAtMs: before.heldSinceAtMs,
      nextProbeAtMs: harness.clock.wallMs(),
      probeGeneration: before.probeGeneration,
    });
    const check = controlledSend<ProbeSend>();
    const running = runProbe(
      configured,
      probeRequest({ key: DELIVERY, send: check.send }),
    );
    await harness.clock.advance(0);
    expect(await recordOf(harness)).toMatchObject({
      state: "half-open",
      probeGeneration: before.probeGeneration + 1,
      recoveryEpoch: before.recoveryEpoch,
      probe: { owner: "owner-a", coordinatorFence: 7 },
    });
    check.release({ kind: "success" });
    const result = await running;
    expect(result.ok && result.value).toMatchObject({
      applied: true,
      state: "closed",
    });
    expect(await recordOf(harness)).toMatchObject({
      state: "closed",
      failures: 0,
      nextProbeAtMs: null,
      heldSinceAtMs: null,
    });
    expect(check.sends()).toBe(1);
  });

  test("a failed probe of the configured check reopens the hold", async () => {
    const harness = createHarness();
    await holdForOperator(harness);
    const configured = await configure(harness);
    harness.clock.queueSamples(0.5);
    const result = await runProbe(
      configured,
      probeRequest({
        key: DELIVERY,
        send: () =>
          Promise.resolve<ProbeSend>({
            kind: "remote-failure",
            cause: "unreachable",
          }),
      }),
    );
    expect(result.ok && result.value).toMatchObject({ state: "open" });
    expect((await recordOf(harness)).state).toBe("open");
  });

  test("a success after the lease expired cannot close the hold and is charged once", async () => {
    const harness = createHarness();
    await holdForOperator(harness);
    const configured = await configure(harness);
    const late = controlledSend<ProbeSend>();
    const running = runProbe(
      configured,
      probeRequest({ key: DELIVERY, send: late.send }),
    );
    await harness.clock.advance(0);
    await harness.clock.advance(15_000);
    late.release({ kind: "success" });
    const result = await running;
    expect(result.ok && result.value).toMatchObject({ applied: false });
    expect((await recordOf(harness)).state).not.toBe("closed");
    expect(probes(harness).map((entry) => entry.state)).toEqual(["sent"]);
    const again = await harness.budget.settle(probes(harness)[0]?.id ?? "", {
      sent: true,
    });
    expect(again.ok && again.value.firstSettlement).toBe(false);
    expect(
      (await expireProbeLease(configured, DELIVERY)).ok &&
        (await recordOf(harness)).state,
    ).toBe("open");
  });

  test("a success of a superseded generation cannot close the hold", async () => {
    const harness = createHarness();
    await holdForOperator(harness);
    const configured = await configure(harness);
    const old = controlledSend<ProbeSend>();
    const stale = runProbe(
      configured,
      probeRequest({ key: DELIVERY, owner: "owner-a", send: old.send }),
    );
    await harness.clock.advance(0);
    await harness.clock.advance(15_000);
    expect((await expireProbeLease(configured, DELIVERY)).ok).toBe(true);
    await harness.clock.advance(20_000);
    const current = controlledSend<ProbeSend>();
    const fresh = runProbe(
      configured,
      probeRequest({ key: DELIVERY, owner: "owner-b", send: current.send }),
    );
    await harness.clock.advance(0);
    old.release({ kind: "success" });
    const staleResult = await stale;
    expect(staleResult.ok && staleResult.value).toMatchObject({
      applied: false,
      state: "half-open",
    });
    expect((await recordOf(harness)).probe?.owner).toBe("owner-b");
    expect(probes(harness).map((entry) => entry.state)).toEqual([
      "sent",
      "reserved",
    ]);
    current.release({ kind: "success" });
    expect((await fresh).ok && (await recordOf(harness)).state).toBe("closed");
  });

  test("a success from an earlier recovery epoch cannot close the hold", async () => {
    const harness = createHarness();
    await holdForOperator(harness);
    const configured = await configure(harness);
    const old = controlledSend<ProbeSend>();
    const running = runProbe(
      configured,
      probeRequest({ key: DELIVERY, send: old.send }),
    );
    await harness.clock.advance(0);
    expect((await recoverKey(configured, DELIVERY, 2)).ok).toBe(true);
    old.release({ kind: "success" });
    const result = await running;
    expect(result.ok && result.value).toMatchObject({ applied: false });
    expect(await recordOf(harness)).toMatchObject({
      state: "open",
      recoveryEpoch: 2,
    });
    expect(probes(harness).map((entry) => entry.state)).toEqual(["sent"]);
  });
});

describe("an operator configuration that changes no record", () => {
  const invalid: Record<string, unknown[]> = {
    "an unregistered key": [
      { key: "elsewhere", safeCheck: true, repair: true },
    ],
    "a repair without a safe check": [
      { key: DELIVERY, safeCheck: false, repair: true },
    ],
    "a key named twice": [
      { key: DELIVERY, safeCheck: true, repair: true },
      { key: DELIVERY, safeCheck: true, repair: false },
    ],
    "an unknown field": [
      { key: DELIVERY, safeCheck: true, repair: true, reason: "fixed" },
    ],
    "a field of the wrong type": [
      { key: DELIVERY, safeCheck: "yes", repair: true },
    ],
    "a valid entry beside an invalid one": [
      { key: DELIVERY, safeCheck: true, repair: true },
      { key: TRACKER, safeCheck: true },
    ],
    "more entries than keys can be registered": Array.from(
      { length: 65 },
      () => ({ key: DELIVERY, safeCheck: true, repair: true }),
    ),
  };

  for (const [name, entries] of Object.entries(invalid))
    test(`with ${name} is refused, changes no record and keeps the hold`, async () => {
      const harness = createHarness();
      await holdForOperator(harness);
      const delivery = await recordOf(harness);
      const tracker = await recordOf(harness, TRACKER);
      const applied = await applyOperatorConfiguration(harness, entries);
      expect(applied.ok ? "ok" : applied.failure.code).toBe(
        "configuration-invalid",
      );
      expect(await recordOf(harness)).toEqual(delivery);
      expect(await recordOf(harness, TRACKER)).toEqual(tracker);
      expect(harness.registry.get(DELIVERY)?.safeCheck).toBe(false);
    });

  test("a declared check without a repair leaves the hold in operator", async () => {
    const harness = createHarness();
    await holdForOperator(harness);
    const delivery = await recordOf(harness);
    const applied = await applyOperatorConfiguration(harness, [
      { key: DELIVERY, safeCheck: true, repair: false },
    ]);
    expect(applied.ok && applied.value.repaired).toEqual([]);
    expect(await recordOf(harness)).toEqual(delivery);
  });

  test("a repair of a key that is not held for an operator changes nothing", async () => {
    const harness = createHarness();
    const tracker = await recordOf(harness, TRACKER);
    const applied = await applyOperatorConfiguration(harness, [
      { key: TRACKER, safeCheck: true, repair: true },
    ]);
    expect(applied.ok && applied.value.repaired).toEqual([]);
    expect(await recordOf(harness, TRACKER)).toEqual(tracker);
  });
});

describe("an operator configuration whose store fails or stalls", () => {
  const code = (outcome: { ok: boolean; failure?: { code: string } }) =>
    outcome.ok ? "ok" : outcome.failure?.code;

  test("a repair that fails part way keeps the configured registry and the repairs already made", async () => {
    const harness = createHarness();
    await holdForOperator(harness);
    const store: BreakerStore = {
      ...harness.store,
      transact: (key, decide, signal) =>
        key === TRACKER
          ? Promise.resolve(failed("store-unavailable"))
          : harness.store.transact(key, decide, signal),
    };
    const applied = await applyOperatorConfiguration({ ...harness, store }, [
      { key: DELIVERY, safeCheck: true, repair: true },
      { key: TRACKER, safeCheck: true, repair: true },
    ]);
    if (applied.ok) throw new Error("the second repair must fail");
    expect(applied.failure).toMatchObject({
      code: "store-unavailable",
      repaired: [DELIVERY],
      unsettled: TRACKER,
    });
    expect(applied.failure.registry?.get(DELIVERY)?.safeCheck).toBe(true);
    expect(await recordOf(harness)).toMatchObject({ state: "open" });
    // The same configuration applied again repairs nothing twice.
    const again = await applyOperatorConfiguration(harness, [
      { key: DELIVERY, safeCheck: true, repair: true },
      { key: TRACKER, safeCheck: true, repair: true },
    ]);
    expect(again.ok && again.value.repaired).toEqual([]);
  });

  test("a never-answering store is bounded by the key's lease, a deadline and cancellation", async () => {
    const harness = createHarness();
    await holdForOperator(harness);
    const signals: (AbortSignal | undefined)[] = [];
    const store: BreakerStore = {
      ...harness.store,
      transact(_key, _decide, signal) {
        signals.push(signal);
        return new Promise(() => undefined);
      },
    };
    const deps = { ...harness, store };
    const entries = [{ key: DELIVERY, safeCheck: true, repair: true }];

    const leased = applyOperatorConfiguration(deps, entries);
    await harness.clock.advance(15_000);
    expect(code(await leased)).toBe("deadline-passed");
    expect(signals[0]?.aborted).toBe(true);

    const bounded = applyOperatorConfiguration(
      deps,
      entries,
      startDeadline(harness.clock, { allowancesMs: [2_000] }),
    );
    await harness.clock.advance(2_000);
    expect(code(await bounded)).toBe("deadline-passed");
    expect(signals[1]?.aborted).toBe(true);

    const controller = new AbortController();
    const cancelled = applyOperatorConfiguration(
      deps,
      entries,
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
    expect((await recordOf(harness)).state).toBe("operator");
  });

  test("a repair decided after its wait ended writes nothing", async () => {
    const harness = createHarness();
    await holdForOperator(harness);
    let decideLate: (() => unknown) | undefined;
    const store: BreakerStore = {
      ...harness.store,
      transact(key, decide) {
        decideLate = () => harness.store.transact(key, decide);
        return new Promise(() => undefined);
      },
    };
    const applying = applyOperatorConfiguration({ ...harness, store }, [
      { key: DELIVERY, safeCheck: true, repair: true },
    ]);
    await harness.clock.advance(15_000);
    expect(code(await applying)).toBe("deadline-passed");
    if (decideLate === undefined) throw new Error("no transaction was started");
    await decideLate();
    expect((await recordOf(harness)).state).toBe("operator");
  });
});

describe("the Health holds projection on the operator path", () => {
  test("validates and names no destination, owner, fence, generation or reason", async () => {
    const harness = createHarness();
    await holdForOperator(harness);
    const configured = await configure(harness);
    const check = controlledSend<ProbeSend>();
    const running = runProbe(
      configured,
      probeRequest({ key: DELIVERY, owner: "owner-secret", send: check.send }),
    );
    await harness.clock.advance(0);
    for (const state of ["half-open", "closed"] as const) {
      const record = await recordOf(harness);
      expect(record.state).toBe(state);
      const projection = projectHolds(
        configured.registry,
        [record],
        () => true,
      );
      expect(isHubCircuitBreakers(projection)).toBe(true);
      const text = JSON.stringify(projection);
      for (const secret of ["internal.example", "owner-secret", "Fence"])
        expect(text).not.toContain(secret);
      expect(text).not.toContain("eneration");
      expect(text).not.toContain("reason");
      check.release({ kind: "success" });
      await running;
    }
  });
});
