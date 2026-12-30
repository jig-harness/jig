// Scope: one Linear issue that a host claims, whose changes the test announces to
// the Hub and has it read when it wants to.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { drainSourceInvalidations } from "../../packages/hub/src/intake/drain.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import {
  makeLinearIssue,
  ORG_A,
  type StandInLinearIssue,
  TEAM_A,
} from "./hub-linear-e2e-fixture.ts";
import { openAttempts } from "./hub-linear-e2e-harness.ts";
import { openE2eWorld } from "./hub-linear-e2e-world.ts";

export const ID = "lin-70";
export const WORK_ID = `issue:${ORG_A}:${TEAM_A}:${ID}`;
export const PARTITION = trackerPartition(ORG_A);
export const TARGET = JSON.stringify([TEAM_A, ID]);
export const now = () => Temporal.Now.instant().epochMilliseconds;

/** A host, the Hub and one Linear issue that is offered for pickup. */
export async function openClaimWorld(
  overrides: Partial<StandInLinearIssue> = {},
  harness: Parameters<typeof openAttempts>[1] = {},
  runnerChecks: Parameters<typeof openAttempts>[2] = {},
) {
  const world = await openE2eWorld(false);
  const issue = makeLinearIssue(ID, overrides);
  world.linear.issues.set(ID, issue);
  await world.offerPickup(ID);
  const reads: Promise<void>[] = [];
  let deliveries = 0;
  let host: ReturnType<typeof openAttempts> | undefined;

  /** Linear's delivery reached the Hub, which has yet to read the issue. */
  async function announce() {
    deliveries += 1;
    const told = await world.storage.recordWebhookDelivery({
      partition: PARTITION,
      target: TARGET,
      authenticatedIdentity: `linear:${deliveries}`,
      bodyDigest: `sha256:${String(deliveries).padStart(64, "0")}`,
      receivedAtMs: now(),
    });
    expect(told.ok).toBe(true);
    await drainSourceInvalidations(world.storage, PARTITION, { nowMs: now });
  }

  return {
    ...world,
    issue,
    /** Opened when it is first used, as only one process may hold its ledger. */
    get host() {
      host ??= openAttempts(world, harness, runnerChecks);
      return host;
    },
    announce,
    /** Announce a change now and read the issue after a while. */
    async announceAndRead(afterMs = 700) {
      await announce();
      reads.push(sleep(afterMs).then(() => world.pollLinear()));
    },
    remaining: () =>
      world.storage
        .pickupWork({
          partition: PARTITION,
          repositoryIds: [TEAM_A],
          label: "ready-for-hub",
          workIdOf: () => WORK_ID,
        })
        .issues.find(({ workId }) => workId === WORK_ID)?.remaining,
    async [Symbol.asyncDispose]() {
      await Promise.all(reads);
      await world[Symbol.asyncDispose]();
    },
  };
}

export type ClaimWorld = Awaited<ReturnType<typeof openClaimWorld>>;

/** What offers issues for pickup by itself, over the Hub of `world`. */
export function evaluator(world: ClaimWorld) {
  const source = world.intake.issues;
  assert(source, "No issue source is configured");
  return createPickups({
    storage: world.storage,
    clock: { wallMs: now, sleep: async () => "elapsed" },
    source,
    inTurn: (run) => run(),
    random: randomBytes,
  });
}

/** Run `act` once, right after Linear made the claim's `kind` of write. */
export function after(
  world: ClaimWorld,
  kind: "claim-state" | "claim-assign",
  act: () => Promise<void> | void,
) {
  let done = false;
  world.linear.setOnAfterMutation(async (made) => {
    if (made !== kind || done) return;
    done = true;
    await act();
  });
}

export const released = (world: ClaimWorld) =>
  world.host.events.findLast(({ event }) => event === "released")?.details;
