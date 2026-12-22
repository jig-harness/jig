import { describe, expect, test } from "bun:test";
import { createMemoryBreakerStore } from "../../adapters/memory-breaker-store.ts";
import { startDeadline } from "../clock.ts";
import {
  type CallRequest,
  type SendResult,
  governedCall,
} from "../governed-call.ts";
import { ok } from "../outcome.ts";
import {
  DELIVERY,
  TRACKER,
  controlledSend,
  createHarness,
  uniqueRequestId,
  unreachableExhausted,
} from "./harness.ts";

function request(
  harness: ReturnType<typeof createHarness>,
  send: CallRequest<string>["send"],
  key = TRACKER,
): CallRequest<string> {
  return {
    key,
    cost: 1,
    requestId: uniqueRequestId("call-attempt"),
    deadline: startDeadline(harness.clock, { allowancesMs: [30_000] }),
    send,
  };
}

const succeeds = () =>
  Promise.resolve<SendResult<string>>({ kind: "success", value: "done" });
const fails = (result: SendResult<string>) => () => Promise.resolve(result);

async function recordOf(
  harness: ReturnType<typeof createHarness>,
  key = TRACKER,
) {
  const read = await harness.store.read(key);
  if (!read.ok) throw new Error("the store must answer");
  return read.value;
}

describe("an ordinary call", () => {
  test("reserves the budget once, sends once and settles as sent", async () => {
    const harness = createHarness();
    const result = await governedCall(harness, request(harness, succeeds));
    expect(result).toEqual(ok("done"));
    expect(
      harness.budget
        .ledger()
        .map((entry) => [entry.kind, entry.cost, entry.state]),
    ).toEqual([["call", 1, "sent"]]);
  });

  test("a failed call is charged like any other", async () => {
    const harness = createHarness();
    const result = await governedCall(
      harness,
      request(
        harness,
        fails({
          kind: "remote-failure",
          cause: "server-fault",
          exhausted: false,
        }),
      ),
    );
    expect(result.ok ? "" : result.failure).toEqual({
      code: "server-fault",
      requests: 1,
      held: false,
      waitMs: null,
    });
    expect(harness.budget.charged()).toBe(1);
  });

  test("an exhausted unreachable failure opens the hold with cause, start and due time", async () => {
    const harness = createHarness();
    harness.clock.queueSamples(0);
    const heldAt = harness.clock.wallMs();
    await governedCall(harness, request(harness, fails(unreachableExhausted)));
    const record = await recordOf(harness);
    expect(record).toMatchObject({
      state: "open",
      cause: "unreachable",
      heldSinceAtMs: heldAt,
      failures: 1,
      nextProbeAtMs: heldAt + 5_000,
    });
    expect(harness.clock.samplesTaken()).toBe(1);
  });

  test("a call while held is refused unsent, uncounted and uncharged, with the wait", async () => {
    const harness = createHarness();
    harness.clock.queueSamples(0.999999);
    await governedCall(harness, request(harness, fails(unreachableExhausted)));
    await harness.clock.advance(2_000);
    const revision = (await recordOf(harness)).revision;
    const charged = harness.budget.charged();
    let sends = 0;
    const refused = await governedCall(
      harness,
      request(harness, () => {
        sends += 1;
        return succeeds();
      }),
    );
    expect(refused.ok ? "" : refused.failure).toEqual({
      code: "unreachable",
      requests: 0,
      held: true,
      waitMs: 8_000,
    });
    expect(sends).toBe(0);
    expect(harness.budget.charged()).toBe(charged);
    expect(harness.budget.ledger()).toHaveLength(1);
    expect((await recordOf(harness)).revision).toBe(revision);
    expect(harness.clock.samplesTaken()).toBe(1);
  });

  test("a key without a safe recovery check needs an operator", async () => {
    const harness = createHarness();
    await governedCall(
      harness,
      request(harness, fails(unreachableExhausted), DELIVERY),
    );
    expect(await recordOf(harness, DELIVERY)).toMatchObject({
      state: "operator",
      cause: "unreachable",
      nextProbeAtMs: null,
    });
    expect(harness.clock.samplesTaken()).toBe(0);
    const refused = await governedCall(
      harness,
      request(harness, succeeds, DELIVERY),
    );
    expect(refused.ok ? "" : refused.failure).toMatchObject({
      held: true,
      waitMs: null,
    });
  });

  test("quota waits, contention, missing access, invalid replies and cancellation never trip it", async () => {
    const harness = createHarness();
    for (const code of [
      "quota-wait",
      "local-contention",
      "access-missing",
      "invalid-reply",
      "cancelled",
    ] as const) {
      const result = await governedCall(
        harness,
        request(harness, fails({ kind: "refused", code })),
      );
      expect(result.ok ? "" : result.failure.code).toBe(code);
    }
    expect((await recordOf(harness)).state).toBe("closed");
    expect(harness.clock.samplesTaken()).toBe(0);
  });

  test("a call cancelled in flight never trips it, even when the transport reports the aborted read as unreachable", async () => {
    const harness = createHarness();
    const controller = new AbortController();
    const result = await governedCall(harness, {
      key: TRACKER,
      cost: 1,
      requestId: uniqueRequestId("call-attempt"),
      deadline: startDeadline(harness.clock, {
        allowancesMs: [30_000],
        signal: controller.signal,
      }),
      send: () => {
        controller.abort();
        return Promise.resolve(unreachableExhausted);
      },
    });
    expect(result.ok ? "" : result.failure.code).toBe("cancelled");
    expect(result.ok ? null : result.failure.requests).toBe(1);
    expect((await recordOf(harness)).state).toBe("closed");
    expect(harness.clock.samplesTaken()).toBe(0);
    expect(harness.budget.charged()).toBe(1);
  });

  test("a transport that throws after the caller cancelled reads as cancelled, not as a defect", async () => {
    const harness = createHarness();
    const controller = new AbortController();
    const result = await governedCall(harness, {
      key: TRACKER,
      cost: 1,
      requestId: uniqueRequestId("call-attempt"),
      deadline: startDeadline(harness.clock, {
        allowancesMs: [30_000],
        signal: controller.signal,
      }),
      send: () => {
        controller.abort();
        return Promise.reject(new Error("aborted"));
      },
    });
    expect(result.ok ? "" : result.failure.code).toBe("cancelled");
    expect((await recordOf(harness)).state).toBe("closed");
  });

  test("a hold opened while the call reserved its budget refuses it unsent and refunds it", async () => {
    const harness = createHarness();
    // Another call fails and opens the hold while this one is reserving.
    const racing = {
      ...harness,
      budget: {
        ...harness.budget,
        reserve: async (
          attempt: Parameters<typeof harness.budget.reserve>[0],
        ) => {
          const reserved = await harness.budget.reserve(attempt);
          await governedCall(
            harness,
            request(harness, fails(unreachableExhausted)),
          );
          return reserved;
        },
      },
    };
    let sends = 0;
    const result = await governedCall(
      racing,
      request(harness, () => {
        sends += 1;
        return succeeds();
      }),
    );
    expect(result.ok ? "" : result.failure.code).toBe("unreachable");
    expect(result.ok ? null : result.failure.held).toBe(true);
    expect(sends).toBe(0);
    expect(harness.budget.charged()).toBe(1);
  });

  test("a failure whose retries are not spent leaves the key closed", async () => {
    const harness = createHarness();
    await governedCall(
      harness,
      request(
        harness,
        fails({
          kind: "remote-failure",
          cause: "unreachable",
          exhausted: false,
        }),
      ),
    );
    expect((await recordOf(harness)).state).toBe("closed");
  });

  test("a result from an earlier revision cannot reopen a hold that closed since", async () => {
    const harness = createHarness();
    const slow = controlledSend<SendResult<string>>();
    const late = governedCall(harness, request(harness, slow.send));
    await harness.clock.advance(0);
    // Meanwhile the key opens, a probe closes it and the revision moves on.
    await governedCall(harness, request(harness, fails(unreachableExhausted)));
    await harness.store.transact(TRACKER, (current) => ({
      next: {
        ...current,
        state: "closed",
        cause: null,
        heldSinceAtMs: null,
        nextProbeAtMs: null,
      },
      answer: null,
    }));
    slow.release(unreachableExhausted);
    await late;
    expect((await recordOf(harness)).state).toBe("closed");
  });

  test("two calls failing together open one hold and draw one delay", async () => {
    const harness = createHarness();
    const first = controlledSend<SendResult<string>>();
    const second = controlledSend<SendResult<string>>();
    const a = governedCall(harness, request(harness, first.send));
    const b = governedCall(harness, request(harness, second.send));
    await harness.clock.advance(0);
    first.release(unreachableExhausted);
    second.release(unreachableExhausted);
    await Promise.all([a, b]);
    expect(harness.clock.samplesTaken()).toBe(1);
    expect((await recordOf(harness)).failures).toBe(1);
  });

  test("a spent budget sends nothing and keeps the key closed", async () => {
    const harness = createHarness({ capacity: 1 });
    await governedCall(harness, request(harness, succeeds));
    let sends = 0;
    const refused = await governedCall(
      harness,
      request(harness, () => {
        sends += 1;
        return succeeds();
      }),
    );
    expect(refused.ok ? "" : refused.failure).toMatchObject({
      code: "budget-exhausted",
      requests: 0,
    });
    expect(sends).toBe(0);
    expect((await recordOf(harness)).state).toBe("closed");
  });

  test("a spent budget that names its reset reports the wait", async () => {
    const resetAtMs = createHarness().clock.wallMs() + 45_000;
    const harness = createHarness({ capacity: 1, resetAtMs });
    await governedCall(harness, request(harness, succeeds));
    await harness.clock.advance(5_000);
    const refused = await governedCall(harness, request(harness, succeeds));
    expect(refused.ok ? "" : refused.failure).toEqual({
      code: "budget-exhausted",
      requests: 0,
      held: false,
      waitMs: 40_000,
    });
  });

  test("an expired or cancelled call sends nothing and charges nothing", async () => {
    const harness = createHarness();
    const controller = new AbortController();
    controller.abort();
    const cancelled = await governedCall(harness, {
      ...request(harness, succeeds),
      deadline: startDeadline(harness.clock, {
        allowancesMs: [1_000],
        signal: controller.signal,
      }),
    });
    const expired = await governedCall(harness, {
      ...request(harness, succeeds),
      deadline: startDeadline(harness.clock, { allowancesMs: [0] }),
    });
    expect(
      [cancelled, expired].map((result) =>
        result.ok ? "" : result.failure.code,
      ),
    ).toEqual(["cancelled", "deadline-passed"]);
    expect(harness.budget.ledger()).toHaveLength(0);
  });

  test("a deadline spent while reserving refunds the reservation", async () => {
    const harness = createHarness();
    const deadline = startDeadline(harness.clock, { allowancesMs: [1_000] });
    const reserve = harness.budget.reserve.bind(harness.budget);
    harness.budget.reserve = async (attempt) => {
      const reserved = await reserve(attempt);
      await harness.clock.advance(2_000);
      return reserved;
    };
    const result = await governedCall(harness, {
      ...request(harness, succeeds),
      deadline,
    });
    expect(result.ok ? "" : result.failure.code).toBe("deadline-passed");
    expect(harness.budget.charged()).toBe(0);
  });

  test("a throwing transport is a defect with no text and is charged once", async () => {
    const harness = createHarness();
    const result = await governedCall(
      harness,
      request(harness, () =>
        Promise.reject(
          new Error(
            "ghp_0123456789abcdefghijklmnopqrstuvwxyz in /home/someone/key",
          ),
        ),
      ),
    );
    expect(result.ok ? "" : result.failure).toEqual({
      code: "defect",
      requests: 1,
      held: false,
      waitMs: null,
    });
    expect(JSON.stringify(result)).not.toContain("ghp_");
    expect(harness.budget.charged()).toBe(1);
    expect((await recordOf(harness)).state).toBe("closed");
  });

  test("an unregistered key is refused unsent", async () => {
    const harness = createHarness();
    const result = await governedCall(
      harness,
      request(harness, succeeds, "unknown"),
    );
    expect(result.ok ? "" : result.failure).toMatchObject({
      code: "key-unregistered",
      requests: 0,
    });
  });

  test("an unavailable store refuses unsent", async () => {
    const harness = createHarness({
      store: {
        ...createMemoryBreakerStore({ recoveryEpoch: 1 }),
        read: () =>
          Promise.resolve({
            ok: false,
            failure: { code: "store-unavailable" },
          }),
      },
    });
    const result = await governedCall(harness, request(harness, succeeds));
    expect(result.ok ? "" : result.failure).toMatchObject({
      code: "store-unavailable",
      requests: 0,
    });
    expect(harness.budget.ledger()).toHaveLength(0);
  });

  test("a success returned after the caller aborted is not accepted", async () => {
    const harness = createHarness();
    const controller = new AbortController();
    const result = await governedCall(harness, {
      key: TRACKER,
      cost: 1,
      requestId: uniqueRequestId("call-attempt"),
      deadline: startDeadline(harness.clock, {
        allowancesMs: [30_000],
        signal: controller.signal,
      }),
      send: () => {
        controller.abort();
        return Promise.resolve<SendResult<string>>({
          kind: "success",
          value: "done",
        });
      },
    });
    expect(result.ok ? "" : result.failure).toMatchObject({
      code: "cancelled",
      requests: 1,
    });
    expect((await recordOf(harness)).state).toBe("closed");
  });

  test("a success returned after the deadline expired is not accepted", async () => {
    const harness = createHarness();
    const result = await governedCall(harness, {
      key: TRACKER,
      cost: 1,
      requestId: uniqueRequestId("call-attempt"),
      deadline: startDeadline(harness.clock, { allowancesMs: [1_000] }),
      send: async () => {
        await harness.clock.advance(1_000);
        return { kind: "success", value: "done" };
      },
    });
    expect(result.ok ? "" : result.failure).toMatchObject({
      code: "deadline-passed",
      requests: 1,
    });
    expect(harness.budget.charged()).toBe(1);
    expect((await recordOf(harness)).state).toBe("closed");
  });

  test("a transport that ignores its deadline cannot hold the call or its reservation", async () => {
    const harness = createHarness();
    const hangs = new Promise<SendResult<string>>(() => undefined);
    const running = governedCall(harness, {
      key: TRACKER,
      cost: 1,
      requestId: uniqueRequestId("call-attempt"),
      deadline: startDeadline(harness.clock, { allowancesMs: [1_000] }),
      send: () => hangs,
    });
    await harness.clock.advance(0);
    await harness.clock.advance(1_000);
    const result = await running;
    expect(result.ok ? "" : result.failure).toMatchObject({
      code: "deadline-passed",
      requests: 1,
    });
    expect(harness.budget.ledger()[0]?.state).toBe("sent");
  });

  test("a failed budget settlement is surfaced with its reservation for reconciliation", async () => {
    const harness = createHarness();
    const budget = {
      ...harness.budget,
      settle: () =>
        Promise.resolve({
          ok: false as const,
          failure: { code: "budget-unavailable" as const },
        }),
    };
    const result = await governedCall(
      { ...harness, budget },
      request(harness, succeeds),
    );
    expect(result.ok ? "" : result.failure).toMatchObject({
      code: "budget-unavailable",
      requests: 1,
      reconciliation: {
        code: "budget-unavailable",
        reservationId: "reservation-1",
        sent: true,
      },
    });
  });

  test("a failed refund is surfaced with its reservation for reconciliation", async () => {
    const harness = createHarness();
    const deadline = startDeadline(harness.clock, { allowancesMs: [1_000] });
    const budget = {
      ...harness.budget,
      reserve: async (
        attempt: Parameters<typeof harness.budget.reserve>[0],
      ) => {
        const reserved = await harness.budget.reserve(attempt);
        await harness.clock.advance(2_000);
        return reserved;
      },
      settle: () =>
        Promise.resolve({
          ok: false as const,
          failure: { code: "reservation-unknown" as const },
        }),
    };
    const result = await governedCall(
      { ...harness, budget },
      { ...request(harness, succeeds), deadline },
    );
    expect(result.ok ? "" : result.failure).toMatchObject({
      code: "deadline-passed",
      requests: 0,
      reconciliation: {
        code: "reservation-unknown",
        reservationId: "reservation-1",
        sent: false,
      },
    });
  });

  test("a reserve that ignores its signal returns bounded uncertainty instead of waiting", async () => {
    const harness = createHarness();
    const deadline = startDeadline(harness.clock, { allowancesMs: [1_000] });
    const budget = {
      ...harness.budget,
      reserve: () => new Promise<never>(() => undefined),
    };
    const running = governedCall(
      { ...harness, budget },
      { ...request(harness, succeeds), deadline },
    );
    await harness.clock.advance(0);
    await harness.clock.advance(1_000);
    const result = await running;
    expect(result.ok ? "" : result.failure).toMatchObject({
      code: "deadline-passed",
      requests: 0,
      reconciliation: {
        code: "budget-unavailable",
        reservationId: null,
        sent: false,
        request: { key: TRACKER, kind: "call", cost: 1 },
      },
    });
  });

  test("a forward wall step ends a hanging transport on the next bounded wake", async () => {
    const harness = createHarness();
    const hanging = new Promise<SendResult<string>>(() => undefined);
    let sendSignal: AbortSignal | undefined;
    const running = governedCall(harness, {
      key: TRACKER,
      cost: 1,
      requestId: uniqueRequestId("call-attempt"),
      deadline: startDeadline(harness.clock, {
        allowancesMs: [30_000],
        wallDeadlineMs: harness.clock.wallMs() + 30_000,
      }),
      send: ({ deadline }) => {
        sendSignal = deadline.signal;
        return hanging;
      },
    });
    await harness.clock.advance(0);
    await harness.clock.advance(1_000);
    harness.clock.stepWall(60_000);
    await harness.clock.advance(1_000);
    const result = await running;
    expect(result.ok ? "" : result.failure).toMatchObject({
      code: "deadline-passed",
      requests: 1,
    });
    expect(sendSignal?.aborted).toBe(true);
    expect(harness.budget.ledger()[0]?.state).toBe("sent");
  });

  test("a slow settlement cannot stop a timely exhausted failure from opening the hold", async () => {
    const harness = createHarness();
    const deadline = startDeadline(harness.clock, { allowancesMs: [1_000] });
    const budget = {
      ...harness.budget,
      settle: () => new Promise<never>(() => undefined),
    };
    const running = governedCall(
      { ...harness, budget },
      { ...request(harness, fails(unreachableExhausted)), deadline },
    );
    await harness.clock.advance(0);
    expect((await recordOf(harness)).state).toBe("open");
    await harness.clock.advance(1_000);
    const result = await running;
    expect(result.ok ? "" : result.failure).toMatchObject({
      code: "unreachable",
      requests: 1,
      reconciliation: {
        code: "budget-unavailable",
        reservationId: "reservation-1",
        sent: true,
      },
    });
  });

  test("a reservation answered after the bounded turns is refunded instead of stranded", async () => {
    const harness = createHarness();
    const deadline = startDeadline(harness.clock, { allowancesMs: [1_000] });
    const gate = Promise.withResolvers<void>();
    const budget = {
      ...harness.budget,
      reserve: async (
        attempt: Parameters<typeof harness.budget.reserve>[0],
      ) => {
        await gate.promise;
        return harness.budget.reserve(attempt);
      },
    };
    const running = governedCall(
      { ...harness, budget },
      { ...request(harness, succeeds), deadline },
    );
    await harness.clock.advance(0);
    await harness.clock.advance(1_000);
    const result = await running;
    expect(result.ok ? null : result.failure.reconciliation).toMatchObject({
      code: "budget-unavailable",
      reservationId: null,
      sent: false,
      request: { key: TRACKER, kind: "call", cost: 1 },
    });
    gate.resolve();
    await harness.clock.advance(0);
    expect(harness.budget.charged()).toBe(0);
    expect(harness.budget.ledger()[0]?.state).toBe("refunded");
  });

  test("a reserve that throws keeps its request for reconciliation", async () => {
    const harness = createHarness();
    const budget = {
      ...harness.budget,
      reserve: (attempt: Parameters<typeof harness.budget.reserve>[0]) =>
        harness.budget
          .reserve(attempt)
          .then(() => Promise.reject(new Error("acknowledgement lost"))),
    };
    const result = await governedCall(
      { ...harness, budget },
      request(harness, succeeds),
    );
    expect(result.ok ? null : result.failure).toMatchObject({
      code: "budget-unavailable",
      requests: 0,
      reconciliation: {
        code: "budget-unavailable",
        reservationId: null,
        sent: false,
        request: { key: TRACKER, kind: "call", cost: 1 },
      },
    });
    const reconciliation = result.ok
      ? undefined
      : result.failure.reconciliation;
    if (reconciliation?.request === undefined)
      throw new Error("the call must report its reconciliation request");
    expect(harness.budget.charged()).toBe(1);
    const settled = await harness.budget.settleRequest(reconciliation.request, {
      sent: false,
    });
    expect(settled.ok && settled.value.firstSettlement).toBe(true);
    expect(harness.budget.charged()).toBe(0);
  });

  test("a reserve that rejects after its deadline keeps its request for reconciliation", async () => {
    const harness = createHarness();
    const deadline = startDeadline(harness.clock, { allowancesMs: [1_000] });
    const budget = {
      ...harness.budget,
      reserve: async (
        attempt: Parameters<typeof harness.budget.reserve>[0],
        signal?: AbortSignal,
      ) => {
        await harness.budget.reserve(attempt);
        return new Promise<never>((_resolve, reject) => {
          signal?.addEventListener("abort", () =>
            reject(new Error("acknowledgement lost")),
          );
        });
      },
    };
    const running = governedCall(
      { ...harness, budget },
      { ...request(harness, succeeds), deadline },
    );
    await harness.clock.advance(0);
    await harness.clock.advance(1_000);
    const result = await running;
    const reconciliation = result.ok
      ? undefined
      : result.failure.reconciliation;
    expect(reconciliation).toMatchObject({
      code: "budget-unavailable",
      reservationId: null,
      sent: false,
    });
    if (reconciliation?.request === undefined)
      throw new Error("the call must report its reconciliation request");
    expect(harness.budget.charged()).toBe(1);
    const settled = await harness.budget.settleRequest(reconciliation.request, {
      sent: false,
    });
    expect(settled.ok && settled.value.firstSettlement).toBe(true);
    expect(harness.budget.charged()).toBe(0);
  });

  test("a failed late cleanup leaves the reservation for settleRequest", async () => {
    const harness = createHarness();
    const deadline = startDeadline(harness.clock, { allowancesMs: [1_000] });
    const gate = Promise.withResolvers<void>();
    let settleAttempts = 0;
    const budget = {
      ...harness.budget,
      reserve: async (
        attempt: Parameters<typeof harness.budget.reserve>[0],
      ) => {
        await gate.promise;
        return harness.budget.reserve(attempt);
      },
      settle: async (...args: Parameters<typeof harness.budget.settle>) => {
        settleAttempts += 1;
        if (settleAttempts === 1)
          return {
            ok: false as const,
            failure: { code: "budget-unavailable" as const },
          };
        return harness.budget.settle(...args);
      },
    };
    const running = governedCall(
      { ...harness, budget },
      { ...request(harness, succeeds), deadline },
    );
    await harness.clock.advance(0);
    await harness.clock.advance(1_000);
    const result = await running;
    const reconciliation = result.ok
      ? undefined
      : result.failure.reconciliation;
    gate.resolve();
    await harness.clock.advance(0);
    expect(harness.budget.charged()).toBe(1);
    expect(harness.budget.ledger()[0]?.state).toBe("reserved");
    expect(reconciliation?.request).toBeDefined();
    if (reconciliation?.request === undefined)
      throw new Error("the call must report its reconciliation request");
    const settled = await budget.settleRequest(reconciliation.request, {
      sent: false,
    });
    expect(settled.ok && settled.value.firstSettlement).toBe(true);
    expect(harness.budget.charged()).toBe(0);
  });

  test("an unacknowledged reserve's request carries its own identity for reconciliation", async () => {
    const harness = createHarness();
    const deadline = startDeadline(harness.clock, { allowancesMs: [1_000] });
    const budget = {
      ...harness.budget,
      reserve: () => new Promise<never>(() => undefined),
    };
    const running = governedCall(
      { ...harness, budget },
      { ...request(harness, succeeds), deadline },
    );
    await harness.clock.advance(0);
    await harness.clock.advance(1_000);
    const result = await running;
    const reconciliation = result.ok
      ? undefined
      : result.failure.reconciliation;
    expect(reconciliation?.request?.requestId).toEqual(expect.any(String));
    if (reconciliation?.request === undefined) return;
    const settled = await harness.budget.settleRequest(reconciliation.request, {
      sent: false,
    });
    expect(settled.ok ? "" : settled.failure.code).toBe("reservation-unknown");
  });
});
