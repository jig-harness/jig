import { expect, test } from "bun:test";
import { DRAIN_MS, LEASE_MS } from "../../hub/core/claim-operations.ts";
import {
  OWNER_CALL_MS,
  OWNER_LEASE_REUSE_MS,
  type OwnerLeases,
  ownerSession,
} from "../lib/hub-owner.ts";
import {
  OWNER_EFFECT_MS,
  type OwnerDuty,
  ownerLaunchDeadline,
  runOwnerEffect,
  runOwnerLaunch,
} from "../lib/owner-effects.ts";

const REPO = "acme/widgets";
const HOST = "a".repeat(32);
const duties: readonly OwnerDuty[] = [
  "notice",
  "labels",
  "board",
  "steward",
  "reflection",
  "epic-accept",
];

function leased(at: number, left = LEASE_MS): OwnerLeases {
  return {
    host: HOST,
    at,
    leases: new Map([
      [
        REPO,
        {
          repository: REPO,
          owner: HOST,
          status: "leased",
          leaseUntil: at + left,
          drainMs: DRAIN_MS,
        },
      ],
    ]),
  };
}

test("a failed renewal suspends every owner duty while drive and pickup launch callbacks still run", async () => {
  let now = 0;
  let online = true;
  let renewed = 0;
  const session = ownerSession(
    leased(now),
    now,
    async () => {
      renewed++;
      return online ? leased(now) : null;
    },
    () => now,
  );
  const check = session.permit(REPO, true);
  const effects: string[] = [];
  const run = (duty: string) => async () => effects.push(duty);
  for (const duty of duties) await runOwnerEffect(check, duty, run(duty));
  expect(effects).toEqual([...duties]);
  online = false;
  now += OWNER_LEASE_REUSE_MS;
  for (const duty of duties) await runOwnerEffect(check, duty, run(duty));
  await runOwnerLaunch(check, "epic-accept", run("epic-accept"));
  now += 60 * 60_000;
  await runOwnerLaunch(check, "steward", run("steward"));
  await runOwnerLaunch(check, "rearm", run("rearm"));
  await runOwnerLaunch(check, "pickup", run("pickup"));
  expect(effects).toEqual([...duties, "rearm", "pickup"]);
  expect(renewed).toBe(1);
});

test("steward resumes and decisions require a fresh permit at launch and replay", async () => {
  const deny = async () => false;
  const start = async () => "started";
  for (const record of [
    { action: "pickup", stewardResume: "old-pickup" },
    { action: "followup", stewardResume: "old-followup" },
    { action: "rearm", stewardDecision: 1 },
  ]) {
    expect(await runOwnerLaunch(deny, record, start)).toBeUndefined();
    expect(ownerLaunchDeadline(deny, record)).toBe(30_000);
    expect(await runOwnerLaunch(async () => true, record, start)).toBe(
      "started",
    );
  }
});

test("a long tick uses its renewed lease and still requires a full drain margin at start", async () => {
  let now = 0;
  let remaining = LEASE_MS;
  const session = ownerSession(
    leased(now),
    now,
    async () => leased(now, remaining),
    () => now,
  );
  const permit = session.permit(REPO, true);
  now = LEASE_MS - 10_000;
  expect(await permit("steward")).toBe(true);
  now += OWNER_LEASE_REUSE_MS;
  expect(session.owner(REPO, true)).toBe(true);
  expect(await permit("epic-accept")).toBe(true);
  remaining = DRAIN_MS - 1;
  now += OWNER_LEASE_REUSE_MS;
  expect(await permit("epic-accept")).toBe(false);
});

test("a delayed success cannot start an owner effect after the renewal deadline", async () => {
  let now = 0;
  let attempts = 0;
  const session = ownerSession(
    leased(now),
    now,
    async () => {
      attempts++;
      const answer = leased(now);
      now += OWNER_CALL_MS;
      return answer;
    },
    () => now,
  );
  const permit = session.permit(REPO, true);
  const launch = async () => "started";
  now = OWNER_LEASE_REUSE_MS;
  expect(await runOwnerLaunch(permit, "epic-accept", launch)).toBeUndefined();
  expect(await runOwnerLaunch(permit, "steward", launch)).toBeUndefined();
  expect(attempts).toBe(1);
});

test("repeated ownerPermit calls within the reuse window reuse a valid lease without firing renew bursts", async () => {
  let now = 0;
  let renewals = 0;
  const session = ownerSession(
    leased(now),
    now,
    async () => {
      renewals++;
      return leased(now);
    },
    () => now,
  );
  const permit = session.permit(REPO, true);
  // Simulate ~176 owner checks across ~276 ms during a single tick's apply phase.
  for (let i = 0; i < 176; i++) {
    now += i % 2 === 0 ? 1 : 2;
    expect(await permit("labels")).toBe(true);
  }
  expect(renewals).toBe(0);

  // Once the reuse window elapses, one renewal refreshes the lease and covers subsequent checks.
  now = OWNER_LEASE_REUSE_MS;
  expect(await permit("board")).toBe(true);
  expect(renewals).toBe(1);
  for (let i = 0; i < 50; i++) {
    now += 10;
    expect(await permit("notice")).toBe(true);
  }
  expect(renewals).toBe(1);
});

test("lease reuse window preserves the online release drain margin and rejects non-monotonic clocks or paused reuse", async () => {
  expect(OWNER_LEASE_REUSE_MS + OWNER_EFFECT_MS).toBeLessThan(DRAIN_MS);
  let now = 10_000;
  let reuseAllowed = true;
  let renewals = 0;
  const session = ownerSession(
    leased(now),
    now,
    async () => {
      renewals++;
      return reuseAllowed ? leased(now) : null;
    },
    () => now,
    () => reuseAllowed,
  );
  const permit = session.permit(REPO, true);
  // A clock jump backward never reuses a cached lease and fails closed.
  now = 9_999;
  expect(await permit("labels")).toBe(false);
  expect(renewals).toBe(1);
  // Disabling reuse (e.g. hub read became unreachable) forces renewal and fails closed.
  reuseAllowed = false;
  now = 10_000;
  expect(await permit("board")).toBe(false);
  expect(renewals).toBe(2);
});

test("a cached lease whose remaining margin falls below drainMs renews instead of reusing", async () => {
  let now = 0;
  let renewals = 0;
  const session = ownerSession(
    leased(now, DRAIN_MS + 2_000),
    now,
    async () => {
      renewals++;
      return leased(now, LEASE_MS);
    },
    () => now,
  );
  const permit = session.permit(REPO, true);
  now = 1_000;
  expect(await permit("labels")).toBe(true);
  expect(renewals).toBe(0);
  // Still inside the reuse window (3 s < 15 s), but remaining lease (59 s) < DRAIN_MS (60 s).
  now = 3_000;
  expect(await permit("board")).toBe(true);
  expect(renewals).toBe(1);
});

test("concurrent ownerPermit calls past the reuse window coalesce into a single renewal", async () => {
  const now = OWNER_LEASE_REUSE_MS;
  let renewals = 0;
  const session = ownerSession(
    leased(0),
    0,
    async () => {
      renewals++;
      await Bun.sleep(10);
      return leased(now);
    },
    () => now,
  );
  const permit = session.permit(REPO, true);
  const results = await Promise.all([
    permit("labels"),
    permit("board"),
    permit("notice"),
  ]);
  expect(results).toEqual([true, true, true]);
  expect(renewals).toBe(1);
});

test("a burst of owner-gated operations reuses one lease, so a later gated step still runs after renewals would have failed", async () => {
  let now = 0;
  let renewals = 0;
  let settled = 0;
  const session = ownerSession(
    leased(now),
    now,
    async () => {
      renewals++;
      // Simulate transient contention that would have tripped on a burst (e.g. call #21).
      if (renewals >= 21) return null;
      return leased(now);
    },
    () => now,
  );
  const permit = session.permit(REPO, true);
  for (let i = 0; i < 176; i++) {
    now += 1;
    expect(await runOwnerEffect(permit, "labels", async () => i)).toBe(i);
  }
  const answered = await runOwnerEffect(permit, "board", async () => {
    settled++;
    return "settled";
  });
  expect(answered).toBe("settled");
  expect(settled).toBe(1);
  expect(renewals).toBe(0);
});

test("a lease is renewed, not reused, when the wall clock ran ahead of the monotonic clock (suspend)", async () => {
  let mono = 0;
  let wall = 0;
  let renewals = 0;
  const session = ownerSession(
    leased(0),
    0,
    async () => {
      renewals++;
      return leased(mono);
    },
    () => mono,
    () => true,
    () => wall,
  );
  const permit = session.permit(REPO, true);
  mono = 1_000;
  wall = 1_000;
  expect(await permit("labels")).toBe(true);
  expect(renewals).toBe(0);
  // The machine slept: the monotonic clock did not count it.
  mono = 2_000;
  wall = 10 * 60_000;
  expect(await permit("labels")).toBe(true);
  expect(renewals).toBe(1);
});

test("a clock that moves backwards, even past the lease's start, ends reuse of earlier leases", async () => {
  let now = 10_000;
  let renewals = 0;
  const session = ownerSession(
    leased(now),
    now,
    async () => {
      renewals++;
      return leased(now);
    },
    () => now,
  );
  const permit = session.permit(REPO, true);
  now = 14_000;
  expect(await permit("labels")).toBe(true);
  expect(renewals).toBe(0);
  now = 12_000;
  expect(await permit("labels")).toBe(true);
  expect(renewals).toBe(1);
});

test("a caller that joins a renewal fails closed when reuse stops being allowed", async () => {
  const now = OWNER_LEASE_REUSE_MS;
  let reusable = true;
  const session = ownerSession(
    leased(0),
    0,
    async () => {
      await Bun.sleep(20);
      return leased(now);
    },
    () => now,
    () => reusable,
  );
  const permit = session.permit(REPO, true);
  const first = permit("labels");
  reusable = false;
  const joined = await permit("board");
  expect(joined).toBe(false);
  expect(await first).toBe(true);
});

test("a hello whose wall clock ran ahead before the session attached is renewed, not reused", async () => {
  const mono = 1_000;
  const wall = 1_000_000;
  let renewals = 0;
  // The hello began at wall 0 / monotonic 0; the machine slept before attach.
  const session = ownerSession(
    leased(0),
    0,
    async () => {
      renewals++;
      return leased(mono);
    },
    () => mono,
    () => true,
    () => wall,
    0,
  );
  expect(session.owner(REPO, true)).toBe(false);
  expect(await session.permit(REPO, true)("labels")).toBe(true);
  expect(renewals).toBe(1);
});

test("a renewal that spans a suspend or a backwards clock is not authorized, and the clocks realigning does not revive earlier leases", async () => {
  let mono = 100;
  let wall = 100;
  let reusable = false;
  let renewals = 0;
  const session = ownerSession(
    leased(0),
    0,
    async () => {
      renewals++;
      mono += 100;
      if (renewals === 1) wall += 10 * 60_000;
      return leased(mono);
    },
    () => mono,
    () => reusable,
    () => wall,
    0,
  );
  expect(await session.permit(REPO, true)("labels")).toBe(false);
  // The wall clock moves back to its pre-suspend offset.
  wall = mono;
  reusable = true;
  expect(await session.permit(REPO, true)("labels")).toBe(true);
  expect(renewals).toBe(2);
});
