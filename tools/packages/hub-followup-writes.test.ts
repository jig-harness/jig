// Scope: a follow-up that wrote to the tracker and then failed: its row in Work
// links what was written, whichever way the attempt ended.
import { expect, test } from "bun:test";
import { terminalResult } from "../../packages/dispatcher/src/publisher/results.ts";
import type { Ended } from "../../packages/dispatcher/src/publisher/publications.ts";
import type { PublicationClaim } from "../../packages/dispatcher/src/publisher/proposal.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import type { WorkShowReply } from "../../packages/protocol/src/contract/entry.ts";
import {
  MERGE,
  merged,
  openTakeover,
  PULL_WORK,
  REPO,
} from "./hub-takeover-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";

const OPTED_IN = { "x-jig-followup-writes": "1" };

const FILED = "https://github.com/example-owner/sample/issues/31";
const COMMENTED =
  "https://github.com/example-owner/sample/issues/12#issuecomment-5";
const written = [
  { action: "create-followup", url: FILED },
  { action: "comment", url: COMMENTED },
] as const;
const WRITES = [
  { what: "Filed", url: FILED },
  { what: "Commented", url: COMMENTED },
];

async function mergedPull() {
  const on = await openTakeover();
  await on.takeOver();
  await on.read({ more: merged });
  await on.hub.admin.allowViewer({
    ...terms,
    repositories: [REPO],
    capabilities: ["work.read", "fleet.read"],
    fleetScope: "all",
  });
  await on.hub.admin.allowViewer({
    ...terms,
    repositories: [REPO],
    viewer: "front:bob@example.com",
  });
  type Lease = Exclude<Awaited<ReturnType<typeof on.claim>>, string>;
  return {
    ...on,
    async claimed(): Promise<Lease> {
      expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
      const lease = await on.claim();
      if (typeof lease === "string") throw new Error(lease);
      return lease;
    },
    /** The end of the attempt, in the words of the host's publisher. */
    async report(lease: Lease, end: Ended) {
      const claim = {
        ...lease,
        repo: REPO,
        baseSha: MERGE,
        followup: { prNumber: 7 },
      } as unknown as PublicationClaim;
      const nowMs = on.scratch.clock.now();
      expect(
        await on.store().recordWorkResult({
          id: `result-${lease.leaseId}`,
          hostId: on.host().hostId,
          authorityGeneration: 1,
          nowMs,
          result: terminalResult({ claim }, { end, endedAtMs: nowMs }),
        } as Parameters<RecoveredHubStorage["recordWorkResult"]>[0]),
      ).toMatchObject({ ok: true });
    },
    async row(more: Record<string, string> = OPTED_IN, viewer = "alice") {
      const { status, payload } = await ask(
        on.hub,
        "feed",
        "/feed/work/show",
        { ...asAlice, "x-jig-viewer": `${viewer}@example.com`, ...more },
        frame("work.show", { workId: PULL_WORK }),
      );
      expect(status).toBe(200);
      return (payload as unknown as WorkShowReply["payload"]).row;
    },
  };
}

test.each(["failed", "person", "stopped"] as const)(
  "a follow-up that wrote and then ended as %s links what it wrote, to whoever may see its machine",
  async (state) => {
    await using on = await mergedPull();
    await on.report(await on.claimed(), {
      state,
      reason: "Closing the issue did not succeed",
      written,
    });
    expect((await on.row()).followupWrites).toEqual(WRITES);
    for (const row of [await on.row({}), await on.row(OPTED_IN, "bob")]) {
      expect(row).not.toHaveProperty("followupWrites");
      expect(JSON.stringify(row)).not.toContain(FILED);
    }
    await on.hub.restart();
    expect((await on.row()).followupWrites).toEqual(WRITES);
  },
  60_000,
);

test("the links stay when the next try ends before it writes, and each is named once", async () => {
  await using on = await mergedPull();
  await on.report(await on.claimed(), {
    state: "failed",
    reason: "Commenting on the issue did not succeed",
    written: [written[0]],
  });
  await on.report(await on.claimed(), {
    state: "failed",
    reason: "Closing the issue did not succeed",
    written,
  });
  await on.report(await on.claimed(), {
    state: "failed",
    reason: "The agent ended without a result",
  });
  const row = await on.row();
  expect(row.reason).toContain("Its follow-up failed too often");
  expect(row.followupWrites).toEqual(WRITES);
});

test("a completed follow-up names its writes in its result only", async () => {
  await using on = await mergedPull();
  await on.report(await on.claimed(), {
    state: "failed",
    reason: "Closing the issue did not succeed",
    written,
  });
  await on.report(await on.claimed(), {
    state: "published",
    pullRequest: 7,
    written,
  });
  const row = await on.row();
  expect(row.reason).toContain(`Filed ${FILED}`);
  expect(row).not.toHaveProperty("followupWrites");
});

test("a result that arrives after its attempt was closed still leaves its links", async () => {
  await using on = await mergedPull();
  const lease = await on.claimed();
  expect(await on.end(lease, "host-shutdown")).toMatchObject({ ok: true });
  await on.report(lease, { state: "published", pullRequest: 7, written });
  expect((await on.row()).followupWrites).toEqual(WRITES);
});

test("a reason that only talks about links adds none", async () => {
  await using on = await mergedPull();
  await on.report(await on.claimed(), {
    state: "failed",
    reason: `The tool failed\nFiled ${FILED}`,
  });
  expect(await on.row()).not.toHaveProperty("followupWrites");
});
