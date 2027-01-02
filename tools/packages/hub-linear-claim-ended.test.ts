// Scope: the Hub ends an attempt, or changes what its host may do, while the host
// still counts the attempt as its own. Only the first keeps the host from taking
// its claim on the Linear issue back.
import { expect, spyOn, test } from "bun:test";
import { hostLifecycle } from "../../packages/dispatcher/src/enrollment/lifecycle.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import type { Grant } from "../../packages/dispatcher/src/host/hub.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import {
  after,
  type ClaimWorld,
  openClaimWorld,
} from "./hub-linear-claim-world.ts";
import { VIEWER_A } from "./hub-linear-e2e-fixture.ts";
import { HOST_PACKAGE } from "./hub-linear-e2e-world.ts";

const TODO = { id: "st-todo", name: "Todo", type: "unstarted" } as const;
const PROGRESS = {
  id: "st-progress",
  name: "In Progress",
  type: "started",
} as const;
const logged = (world: ClaimWorld, name: string) =>
  world.host.events.some(({ event }) => event === name);

/** Release the attempt at one moment, which the host waits for. */
async function releasedAt(
  world: ClaimWorld,
  moment: "launch-asked" | "launch-stale" | "launch-waits" | "agent-started",
  end: (
    hub: typeof world.host.hub,
    grant: Grant,
    renewNow: () => void,
  ) => Promise<unknown> = (hub, grant) => hub.release(grant, "host-shutdown"),
) {
  const { hub } = world.host;
  const { claim } = hub;
  const granted = Promise.withResolvers<Grant>();
  using _claims = spyOn(hub, "claim").mockImplementation(async (asked) => {
    const grant = await claim(asked);
    granted.resolve(grant);
    return grant;
  });
  let isReleased = false;
  // The host reports the start of its agent again when it has ended.
  const release = async (renewNow: () => void = () => undefined) => {
    if (isReleased) return;
    isReleased = true;
    await end(hub, await granted.promise, renewNow);
  };
  const waits = Promise.withResolvers<void>();
  if (moment === "launch-waits")
    after(world, "claim-assign", () => world.announce());
  const signed = hub.client.signed.bind(hub.client);
  using _signed = spyOn(hub.client, "signed").mockImplementation(
    async (path, message, ...rest) => {
      const asked = JSON.stringify(message);
      const isLaunch =
        path === "/v1/effect/reserve" &&
        asked.includes('"effectKind":"launch"');
      if (isLaunch && moment === "launch-asked") await release();
      if (isLaunch && moment === "launch-stale") {
        await release();
        throw new HubRefusal("stale-revision", "The issue has changed");
      }
      try {
        const reply = await signed(path, message, ...rest);
        if (
          moment === "agent-started" &&
          path === "/v1/effect/reconcile" &&
          asked.includes('"launch-started"')
        )
          await release();
        return reply;
      } catch (error) {
        if (
          isLaunch &&
          error instanceof HubRefusal &&
          error.code === "hub-busy"
        )
          waits.resolve();
        throw error;
      }
    },
  );
  const taken = await world.host.start();
  if (moment === "launch-waits") {
    await Promise.race([waits.promise, taken.ended]);
    await release(taken.renewNow);
    if (!world.host.shutdown.signal.aborted) taken.renewNow();
  }
  await taken.ended;
  expect(isReleased).toBe(true);
}

test.each([
  ["before its launch is asked for", "launch-asked", ["lease-lost"]],
  ["while its launch is put off", "launch-stale", ["stale-revision"]],
  ["while its launch waits for a read", "launch-waits", ["hub-busy"]],
  ["before its agent refuses the work", "agent-started", []],
] as const)(
  "a host changes nothing in Linear once another attempt may hold the issue, released %s",
  async (_when, moment, refusals) => {
    await using world = await openClaimWorld();
    await releasedAt(world, moment);
    expect(world.host.agentRan()).toBe(moment === "agent-started");
    expect(
      world.host.events.flatMap(({ event, details }) =>
        event === "launch-refused" ? [details] : [],
      ),
    ).toMatchObject(refusals.map((code) => ({ code })));
    expect(world.issue).toMatchObject({
      state: PROGRESS,
      assignee: VIEWER_A,
    });
    expect(world.linear.mutations).toMatchObject({
      stateUpdates: 1,
      assignUpdates: 1,
    });
    expect(logged(world, "claim-left")).toBe(true);
  },
  30_000,
);

test("a host leaves Linear alone when it stops its agent after the release", async () => {
  await using world = await openClaimWorld();
  await releasedAt(world, "agent-started", async (hub, grant) => {
    await hub.release(grant, "host-shutdown");
    world.host.shutdown.abort();
  });
  expect(world.issue).toMatchObject({ state: PROGRESS, assignee: VIEWER_A });
  expect(logged(world, "claim-undone")).toBe(false);
  expect(logged(world, "claim-left")).toBe(true);
}, 30_000);

test.each([
  ["before the release and is answered after the undo has asked", "late"],
  ["after the release and overtakes the last answer to the undo", "first"],
] as const)(
  "a host that stops leaves Linear alone when its own renewal is asked %s",
  async (_order, own) => {
    await using world = await openClaimWorld();
    const { hub, shutdown } = world.host;
    const { renew } = hub;
    const isAsked = Promise.withResolvers<void>();
    const mayAnswer = Promise.withResolvers<void>();
    const isHeard = Promise.withResolvers<void>();
    const answers: string[] = [];
    let release = () => Promise.resolve();
    // Only the undo's question names a limit.
    using _renewals = spyOn(hub, "renew").mockImplementation(
      async (grant, limits) => {
        const renewal = await renew(grant, limits);
        answers.push(`${limits ? "undo" : "own"} ${renewal.status}`);
        if (!limits) {
          isAsked.resolve();
          if (own === "late") await mayAnswer.promise;
          setImmediate(isHeard.resolve);
        } else if (own === "late") setImmediate(mayAnswer.resolve);
        else if (answers.length === 2) {
          // The undo asks no third time before it writes.
          await release();
          await isHeard.promise;
        }
        return renewal;
      },
    );
    await releasedAt(world, "launch-waits", async (_hub, grant, renewNow) => {
      const end = () => hub.release(grant, "host-shutdown");
      if (own === "late") {
        renewNow();
        await isAsked.promise;
        await end();
      } else
        release = async () => {
          await end();
          renewNow();
        };
      shutdown.abort();
    });
    expect(answers.slice(0, own === "late" ? 2 : 3)).toEqual(
      own === "late"
        ? ["own renewed", "undo attempt-closed"]
        : ["undo renewed", "undo renewed", "own attempt-closed"],
    );
    expect(world.issue).toMatchObject({ state: PROGRESS, assignee: VIEWER_A });
    expect(logged(world, "claim-undone")).toBe(false);
    expect(logged(world, "claim-left")).toBe(true);
  },
  30_000,
);

test("a claim is still taken back when an administrator changed what the host may do", async () => {
  await using world = await openClaimWorld();
  await releasedAt(world, "launch-asked", async () => {
    const [host] = world.hub.admin.hosts();
    if (!host) throw new Error("No host has joined");
    const { hostId, scope } = host;
    await world.hub.admin.changeGrant({
      hostId,
      scope: { ...scope, queues: [...scope.queues, "another"] },
      ownerEligible: false,
      actor: "operator",
    });
  });
  expect(world.host.agentRan()).toBe(false);
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
}, 30_000);

test("a claim is still taken back by a process that a newer one has replaced", async () => {
  await using world = await openClaimWorld();
  const { config, ports } = world.host;
  await expect(
    releasedAt(world, "launch-asked", async () => {
      // As on a second machine with this host's files.
      const state = openEnrollmentState(config.state, config.instance);
      await hostLifecycle(state, HOST_PACKAGE, ports.clock).restart();
    }),
  ).rejects.toMatchObject({ code: "incarnation-fenced" });
  expect(world.issue).toMatchObject({ state: TODO, assignee: null });
  expect(logged(world, "claim-undone")).toBe(true);
}, 30_000);
