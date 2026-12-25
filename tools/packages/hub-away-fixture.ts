// Scope: work whose host handed in a result and stays away, on an issue and on a
// pull request, and the Inbox cards that a person then has for it.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { createInboxItems } from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { claim, REPO, WORK_ID } from "./hub-offers-fixture.ts";
import { openPickups } from "./hub-pickups-fixture.ts";
import { merged, openTakeover, PULL_WORK } from "./hub-takeover-fixture.ts";

const LEASE = "2".repeat(32);

interface Lease {
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly evidenceRevision: number;
}

export async function issueLine() {
  const on = await openPickups();
  await on.change(12);
  const offered = async () => {
    await on.change(12);
    await on.evaluate();
    return on.feed.poll(null);
  };
  return {
    ...on,
    workId: WORK_ID,
    async next(): Promise<Lease | undefined> {
      const served = await offered();
      const event = served.events.find(({ kind }) => kind === "work.offered");
      if (event?.kind !== "work.offered") return undefined;
      const claimed = await claim(on, { ...served, events: [event] }, LEASE);
      assert(claimed.ok, JSON.stringify(claimed));
      return {
        workId: WORK_ID,
        attempt: claimed.value.attempt,
        leaseId: LEASE,
        evidenceRevision: event.payload.evidenceRevision,
      };
    },
  };
}

export async function pullLine(kind: "offerRound" | "offerFollowup") {
  const on = await openTakeover();
  await on.takeOver();
  const isRound = kind === "offerRound";
  const shown = isRound ? { check: "FAILURE" as const } : { more: merged };
  await on.read(shown);
  return {
    ...on,
    workId: PULL_WORK,
    async next(): Promise<Lease | undefined> {
      if (isRound) await on.read(shown);
      if (!(isRound ? on.rounds() : on.followups()).length) return undefined;
      expect(await on.offer(kind)).toMatchObject({ ok: true });
      const lease = await on.claim();
      assert(typeof lease === "object", String(lease));
      return lease;
    },
  };
}

type Result = Parameters<RecoveredHubStorage["recordWorkResult"]>[0];
export type Line = Awaited<ReturnType<typeof issueLine | typeof pullLine>>;

/** What a person sees of this work who may see these of its hosts, or none. */
export const cardsOf = (
  { hub, scratch, workId }: Line,
  visibleHostIds: readonly string[] = [],
) =>
  createInboxItems({
    storage: hub.hub,
    repositories: [{ repositoryId: String(REPO_ID), repoId: REPO }],
  })
    .items(
      {
        repositories: [REPO],
        visibleHostIds,
        fleetScope: visibleHostIds.length ? "all" : "none",
      } as unknown as ViewerAccess,
      [String(REPO_ID)],
      scratch.clock.now(),
    )
    .items.filter((item) => item.workId === workId);

/** Claim the work, and hand in its result. */
export async function heldBy(on: Line) {
  const { hub, scratch } = on;
  const lease = await on.next();
  const [host] = hub.hub.enrollments();
  assert(lease && host);
  expect(
    await hub.hub.recordWorkResult({
      id: "proposed",
      hostId: host.hostId,
      authorityGeneration: 1,
      nowMs: scratch.clock.now(),
      verifiedHosts: [host.hostId],
      result: {
        ...lease,
        idempotencyKey: "proposed",
        resultKind: "proposal",
        outcome: "proposed",
        completedAtMs: scratch.clock.now(),
      },
    } as unknown as Result),
  ).toMatchObject({ ok: true });
  return { host, lease };
}

export const attemptOf = ({ hub, workId }: Line) =>
  hub.hub.workItem(workId, [String(REPO_ID)])?.attempt;
