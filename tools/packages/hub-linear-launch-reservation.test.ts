import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  EnrollmentFailure,
  HubRefusal,
} from "../../packages/protocol/src/enrollment-failure.ts";
import { untilAnswered } from "../../packages/dispatcher/src/host/lease.ts";
import {
  type ClaimWorld,
  openClaimWorld,
  released,
} from "./hub-linear-claim-world.ts";

const launchPath = "/v1/effect/reserve";
const statusPath = "/v1/effect/status";

function watchReservation(
  intercept: (
    path: string,
    key: string,
    send: () => Promise<Response>,
    signal?: AbortSignal | null,
  ) => Promise<Response>,
) {
  const fetch = globalThis.fetch;
  const keys: string[] = [];
  const mock = spyOn(globalThis, "fetch").mockImplementation(((
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const send = () => fetch(url, init);
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (path !== launchPath && path !== statusPath) return send();
    const { payload } = JSON.parse(String(init?.body));
    if (path === launchPath && payload.effectKind === "launch")
      keys.push(payload.idempotencyKey);
    if (!keys.includes(payload.idempotencyKey)) return send();
    return intercept(path, payload.idempotencyKey, send, init?.signal);
  }) as typeof fetch);
  return { keys, [Symbol.dispose]: () => mock.mockRestore() };
}

const lost = () => Promise.reject(new TypeError("The Hub did not answer"));
const retries = (world: ClaimWorld) =>
  world.host.events.filter(({ event }) => event === "launch-retry");

test.each([true, false])(
  "a lost launch reservation keeps its claim (Hub reserved: %s)",
  async (accepted) => {
    // The stub records its order and waits so the test can inspect the claim
    // while the agent still runs, before shutting down the host.
    const harness = { gateFile: "" };
    await using world = await openClaimWorld({}, harness);
    harness.gateFile = join(world.dir, "open-launch-gate");
    const { host } = world;
    using claims = spyOn(host.hub, "claim");
    const lookups: string[] = [];
    let first = true;
    using reservations = watchReservation(async (path, key, send) => {
      if (path === statusPath) {
        lookups.push(key);
        if (!accepted && lookups.length === 1) return lost();
      } else if (first) {
        first = false;
        if (accepted) {
          const response = await send();
          expect(response.ok).toBe(true);
          await response.body?.cancel();
        }
        return lost();
      }
      return send();
    });
    const taken = await host.start();
    try {
      const deadline = Date.now() + 15_000;
      const ended = taken.ended.then(() => "ended" as const);
      while (!host.agentRan() && Date.now() < deadline) {
        if ((await Promise.race([ended, sleep(10)])) === "ended") break;
      }
      expect(host.agentRan()).toBe(true);
      expect(host.events).toContainEqual(
        expect.objectContaining({
          event: "started",
          details: expect.objectContaining({ attempt: 1 }),
        }),
      );
      expect(claims).toHaveBeenCalledTimes(1);
      expect(reservations.keys).toHaveLength(2);
      const [original, replacement] = reservations.keys;
      if (!original || !replacement) throw new Error("Missing reservation key");
      expect(replacement).not.toBe(original);
      expect(lookups).toEqual(accepted ? [original] : [original, original]);
      expect(retries(world)).toEqual([
        expect.objectContaining({
          details: expect.objectContaining({
            attempt: 1,
            code: accepted ? "never-consumed" : "reserving",
          }),
        }),
      ]);
      expect(host.events.map(({ event }) => event)).not.toContain(
        "claim-undone",
      );
      expect(world.linear.mutations).toMatchObject({
        stateUpdates: 1,
        assignUpdates: 1,
      });
    } finally {
      host.shutdown.abort();
      writeFileSync(harness.gateFile, "");
      await taken.ended;
    }
    expect(released(world)).toMatchObject({
      attempt: 1,
      reason: "host-shutdown",
    });
    expect(host.events.map(({ event }) => event)).toContain("claim-undone");
    expect(world.linear.mutations).toMatchObject({
      stateUpdates: 2,
      assignUpdates: 2,
    });
  },
  30_000,
);

test("an unanswered launch reservation stops waiting at the lease cutoff", async () => {
  await using world = await openClaimWorld();
  const { host } = world;
  const { claim } = host.hub;
  using _claims = spyOn(host.hub, "claim").mockImplementation(
    async (asked) => ({
      ...(await claim(asked)),
      // The host keeps thirty seconds for cleanup before the lease ends.
      endsAtMs: Date.now() + 35_000,
    }),
  );
  let lookups = 0;
  let cancelled = false;
  using reservations = watchReservation(async (path, _key, send, signal) => {
    if (path === launchPath) return lost();
    lookups += 1;
    if (lookups === 1) return lost();
    if (lookups === 2) {
      // The next lookup stalls until cancelled. The release can still reach
      // the Hub and replay the pending reservation once the network is back.
      return sleep(10_000, undefined, { signal: signal ?? undefined })
        .catch(() => {
          cancelled = true;
        })
        .then(lost);
    }
    return send();
  });
  const began = Date.now();
  await host.takeNewest();
  expect(Date.now() - began).toBeLessThan(10_000);
  expect(cancelled).toBe(true);
  expect(reservations.keys).toHaveLength(1);
  expect(host.agentRan()).toBe(false);
  expect(host.events.map(({ event }) => event)).toContain("claim-undone");
  expect(released(world)).toMatchObject({
    attempt: 1,
    reason: "source-ineligible",
  });
  expect(world.linear.mutations).toMatchObject({
    stateUpdates: 2,
    assignUpdates: 2,
  });
  await world.pollLinear();
  expect(world.remaining()).toBe(1);
}, 20_000);

test.each([false, true])(
  "a stalled launch status stops when its lease ends (Hub reported expiry: %s)",
  async (expired) => {
    await using world = await openClaimWorld();
    const { host } = world;
    const { claim } = host.hub;
    using _claims = spyOn(host.hub, "claim").mockImplementation(
      async (asked) => ({
        ...(await claim(asked)),
        endsAtMs: Date.now() + 35_000,
      }),
    );
    const signed = host.hub.client.signed.bind(host.hub.client);
    const { promise: checking, resolve: checked } =
      Promise.withResolvers<void>();
    const renew = host.hub.renew;
    using _renew = spyOn(host.hub, "renew").mockImplementation(async (grant) =>
      expired
        ? {
            leaseId: grant.leaseId,
            status: "lease-expired",
            endsAtMs: Date.now(),
          }
        : renew(grant),
    );
    let reserved = false;
    let cancelled = false;
    using _status = spyOn(host.hub.client, "signed").mockImplementation(
      async (path, message, signer, verify, options) => {
        if (path === statusPath && reserved && !cancelled && options?.signal) {
          checked();
          await sleep(10_000, undefined, { signal: options.signal }).catch(
            () => {
              cancelled = options.signal?.aborted === true;
            },
          );
          throw new EnrollmentFailure(
            "hub-unreachable",
            "The Hub did not answer",
          );
        }
        const reply = await signed(path, message, signer, verify, options);
        if (
          path === launchPath &&
          "payload" in message &&
          (message.payload as { effectKind: string }).effectKind === "launch"
        ) {
          expect(reply).toMatchObject({ kind: "effect.reserved" });
          reserved = true;
        }
        return reply;
      },
    );
    const taken = await host.start();
    await Promise.race([checking, taken.ended]);
    if (expired) taken.renewNow();
    await taken.ended;
    expect(cancelled).toBe(true);
    expect(host.agentRan()).toBe(false);
    expect(host.events.some(({ event }) => event === "claim-undone")).toBe(
      !expired,
    );
    expect(released(world)).toMatchObject({
      attempt: 1,
      reason: "source-ineligible",
    });
    expect(world.linear.mutations).toMatchObject({
      stateUpdates: expired ? 1 : 2,
      assignUpdates: expired ? 1 : 2,
    });
    await world.pollLinear();
    expect(world.remaining()).toBe(1);
  },
  20_000,
);

test.each(["reserve", "status by key", "status by id"])(
  "a signed refusal at %s ends the claim immediately",
  async (refusedAt) => {
    await using world = await openClaimWorld();
    const { host } = world;
    const signed = host.hub.client.signed.bind(host.hub.client);
    let reservations = 0;
    let lookups = 0;
    using _refusal = spyOn(host.hub.client, "signed").mockImplementation(
      async (path, message, ...rest) => {
        if (
          path === launchPath &&
          "payload" in message &&
          (message.payload as { effectKind: string }).effectKind === "launch"
        ) {
          reservations += 1;
          if (refusedAt === "reserve")
            throw new HubRefusal("stale-revision", "The issue changed");
          if (refusedAt === "status by key")
            throw new EnrollmentFailure(
              "hub-unreachable",
              "The Hub did not answer",
            );
        }
        if (
          path === statusPath &&
          "payload" in message &&
          reservations > 0 &&
          (refusedAt === "status by id") ===
            "reservationId" in (message.payload as object) &&
          ++lookups === 1
        )
          throw new HubRefusal("stale-revision", "The issue changed");
        const send = () => signed(path, message, ...rest);
        // A slow disk can outlast the Hub's limit for one request. Asked again
        // under the same key, it answers with the reservation it stored.
        return path === launchPath
          ? untilAnswered(send, host.shutdown.signal)
          : send();
      },
    );
    await host.takeNewest();
    expect(host.agentRan()).toBe(false);
    expect(reservations).toBe(1);
    expect(lookups).toBe(refusedAt === "reserve" ? 0 : 2);
    expect(host.events).toContainEqual(
      expect.objectContaining({
        event: "launch-refused",
        details: expect.objectContaining({ code: "stale-revision" }),
      }),
    );
    expect(retries(world)).toEqual([]);
    expect(host.events.map(({ event }) => event)).toContain("claim-undone");
    expect(released(world)).toMatchObject({
      attempt: 1,
      reason: "source-ineligible",
    });
  },
  60_000,
);
