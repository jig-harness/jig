import { expect, test } from "bun:test";
import { DRAIN_MS, LEASE_MS } from "../../hub/core/claim-operations.ts";
import {
  OWNER_CALL_MS,
  type OwnerLeases,
  ownerSession,
} from "../lib/hub-owner.ts";
import {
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
  for (const duty of duties) await runOwnerEffect(check, duty, run(duty));
  await runOwnerLaunch(check, "epic-accept", run("epic-accept"));
  now += 60 * 60_000;
  await runOwnerLaunch(check, "steward", run("steward"));
  await runOwnerLaunch(check, "rearm", run("rearm"));
  await runOwnerLaunch(check, "pickup", run("pickup"));
  expect(effects).toEqual([...duties, "rearm", "pickup"]);
  expect(renewed).toBe(duties.length + 1);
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
  now += 15_000;
  expect(session.owner(REPO, true)).toBe(true);
  expect(await permit("epic-accept")).toBe(true);
  remaining = DRAIN_MS - 1;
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
  expect(await runOwnerLaunch(permit, "epic-accept", launch)).toBeUndefined();
  expect(await runOwnerLaunch(permit, "steward", launch)).toBeUndefined();
  expect(attempts).toBe(1);
});
