// Scope: what a host tells the Hub of a launch, and that a Hub from before the
// route was recorded still admits it.
import { expect, test } from "bun:test";
import {
  launchSelection,
  routedLaunch,
  spendWait,
} from "../../packages/dispatcher/src/host/attempt-route.ts";
import type { LaunchLedger } from "../../packages/dispatcher/src/host/attempt.ts";
import type { Seat } from "../../packages/dispatcher/src/host/seats.ts";

const seat = {
  route: { stage: "pickup" },
  reason: () => undefined,
  runner: () => ({
    name: "sample",
    kind: "claude",
    model: "claude-sonnet-5-5",
    procedure: "do-item",
    minutes: 5,
    slots: 1,
  }),
} as unknown as Seat;
const signedInSeat: Seat = {
  ...seat,
  runner: () => ({
    ...seat.runner(),
    account: { name: "Cedar", provider: "anthropic", shared: false },
  }),
};

test("a launch names its configured account alias", () => {
  expect(launchSelection(signedInSeat, {}).route).toMatchObject({
    runner: "sample",
    account: "Cedar",
  });
  expect(launchSelection(seat, {}).route).not.toHaveProperty("account");
});

test("a launch names the digest of its brief guidance only when it has one", () => {
  const briefProfile = `sha256:${"b".repeat(64)}`;
  expect(launchSelection(seat, {}, briefProfile).route).toMatchObject({
    briefProfile,
  });
  expect(launchSelection(seat, {}).route).not.toHaveProperty("briefProfile");
});

const lease = {
  workId: "issue:github.com:1:2",
  attempt: 1,
  leaseId: "a".repeat(32),
  grantRevision: 1,
  evidenceRevision: 1,
};
const target = {
  workflow: "pickup" as const,
  ...launchSelection(seat, {}),
  workspaceDigest: `sha256:${"a".repeat(64)}`,
  bindingAuthorityGeneration: 1,
};
const unused = () => Promise.reject(new Error("not asked"));

/** A Hub that answers each launch with the next code, then admits it. */
function hubAnswering(...codes: string[]) {
  const asked: boolean[] = [];
  const routes: unknown[] = [];
  const ledger = {
    perform(_lease: unknown, effect: { target: { route?: unknown } }) {
      asked.push("route" in effect.target);
      routes.push(effect.target.route);
      const code = codes.shift();
      return Promise.resolve(
        code
          ? { state: "not-started", code, reported: true }
          : { state: "running" },
      );
    },
  } as unknown as LaunchLedger;
  return { asked, routes, ledger };
}

test("a Hub that does not know the route is asked again without it, once for an attempt", async () => {
  const { asked, ledger } = hubAnswering("invalid-request", "hub-busy");
  const attempt = {};
  const launch = () =>
    routedLaunch(ledger, attempt).perform(
      lease,
      { effectKind: "launch", target },
      unused,
    );
  expect(await launch()).toMatchObject({ code: "hub-busy" });
  expect(await launch()).toMatchObject({ state: "running" });
  expect(asked).toEqual([true, false, false]);
  // The next attempt asks with it, because the Hub may be newer by then.
  await routedLaunch(ledger, {}).perform(
    lease,
    { effectKind: "launch", target },
    unused,
  );
  expect(asked.at(-1)).toBe(true);
});

test("any other refusal of a launch stands", async () => {
  const { asked, ledger } = hubAnswering("lease-lost");
  expect(
    await routedLaunch(ledger, {}).perform(
      lease,
      { effectKind: "launch", target },
      unused,
    ),
  ).toMatchObject({ code: "lease-lost" });
  expect(asked).toEqual([true]);
});

test("an older Hub can accept the route without the account alias", async () => {
  const { ledger, routes } = hubAnswering("invalid-request");
  const launch = routedLaunch(ledger, {});
  const selection = launchSelection(signedInSeat, {});
  const effect = {
    effectKind: "launch" as const,
    target: { ...target, ...selection },
  };
  expect(await launch.perform(lease, effect, unused)).toMatchObject({
    state: "running",
  });
  expect(routes).toEqual([
    { runner: "sample", supplier: "anthropic", account: "Cedar" },
    { runner: "sample", supplier: "anthropic" },
  ]);
});

test("a metered launch says so and is never asked for with less", async () => {
  const runner = { ...signedInSeat.runner(), metered: true } as const;
  const selection = launchSelection(
    { ...signedInSeat, runner: () => runner },
    {},
  );
  expect(selection.route).toMatchObject({ account: "Cedar", metered: true });
  const { ledger, routes } = hubAnswering("invalid-request");
  const outcome = await routedLaunch(ledger, {}).perform(
    lease,
    { effectKind: "launch", target: { ...target, ...selection } },
    unused,
  );
  expect(routes).toEqual([selection.route]);
  // A Hub from before the spend caps could not hold the account to one.
  expect(spendWait(outcome, runner)).toEqual({
    reason: "The Hub cannot hold this metered account to a spend cap",
    retryMs: 3_600_000,
  });
  expect(spendWait(outcome, seat.runner())).toBeUndefined();
});

test("a launch refused for its account's budget waits as long as the Hub says", () => {
  const refused = {
    state: "not-started",
    code: "budget-exhausted",
    reason: "Spent",
    retryMs: 5,
  };
  expect(spendWait(refused, seat.runner())).toEqual({
    reason: "Spent",
    retryMs: 5,
  });
  for (const other of [
    { state: "running" },
    { ...refused, code: "lease-lost" },
    { ...refused, state: "uncertain" },
  ])
    expect(spendWait(other, seat.runner())).toBeUndefined();
});
