// Scope: the additive `health.deliveries` viewer endpoint over a real Hub: a
// reply that its contract accepts, a merge that no attempt of the Hub opened
// left out, and a viewer without Health access refused.
import { expect, test } from "bun:test";
import {
  DELIVERED_USAGE_PATH,
  type HealthDeliveriesReply,
  isHealthDeliveriesReply,
} from "../../packages/protocol/src/delivered-usage.ts";
import { DAY_MS } from "../../packages/hub/src/storage/measurement/periods.ts";
import { repoPartition } from "../../packages/hub/src/storage/records.ts";
import {
  enrollmentScratch,
  openHub,
} from "../packages/hub-enrollment-fixture.ts";
import {
  ALICE,
  ask,
  bearer,
  browser,
  frame,
  issue,
  tokens,
} from "../packages/hub-viewer-requests.ts";
import { pullRead, readCommit, sha } from "./hub-storage-read-fixture.ts";

const REPO = { repositoryId: "12345", repoId: "sample/widgets" };

test("health.deliveries answers per stage, leaves out a person's merge, and refuses a viewer without Health", async () => {
  using scratch = enrollmentScratch();
  const nowMs = scratch.clock.now();
  await using hub = await openHub(scratch, "health-deliveries", {
    repositories: [REPO],
  });
  const partition = repoPartition("github.com", REPO.repositoryId);
  await hub.hub.addPartition(partition);
  await hub.admin.allowViewer({
    viewer: ALICE,
    capabilities: ["work.read", "health.read"],
    repositories: [REPO.repoId],
    fleetScope: "all",
    lifetimeMs: 90 * DAY_MS,
    actor: "operator",
  });

  // A pull request that a person opened and merged.
  const target = JSON.stringify(["pull", 1]);
  const read = {
    ...pullRead({
      sourceInstanceId: "github.com",
      repo: REPO.repoId,
      prNumber: 1,
      observedAtMs: nowMs,
      state: "merged",
      landed: {
        eventId: "merge",
        revision: 1,
        occurredAtMs: nowMs - DAY_MS,
        beforeSha: sha("b"),
        afterSha: sha("e"),
      },
    }),
    repositoryId: REPO.repositoryId,
  };
  expect(
    await hub.hub.recordTrustedRead(
      readCommit(hub.hub.captureSourceTarget({ partition, target }), [read], {
        sourceUpdatedAtMs: nowMs,
      }),
    ),
  ).toMatchObject({ ok: true });

  const alice = await browser(hub);
  const answered = await ask(
    hub,
    "feed",
    DELIVERED_USAGE_PATH,
    alice,
    frame("health.deliveries", { days: 14 }),
  );
  expect(answered.status).toBe(200);
  const reply = {
    kind: "health.deliveries",
    v: 1,
    id: "reply",
    replyTo: "request",
    payload: answered.payload,
  };
  expect(isHealthDeliveriesReply(reply)).toBe(true);
  const payload =
    answered.payload as unknown as HealthDeliveriesReply["payload"];
  expect(payload.covers).toEqual([REPO.repoId]);
  expect(payload.days).toBe(14);
  expect(payload.recent).toEqual([]);
  expect(
    payload.stages.map(({ stage, deliveries }) => [stage, deliveries]),
  ).toEqual([
    ["pickup", 0],
    ["repair", 0],
    ["follow-up", 0],
    ["all", 0],
  ]);

  const noHealth = await tokens(
    hub,
    alice,
    "issue",
    issue("no-health", { capabilities: ["work.read"] }),
  );
  expect(
    (
      await ask(
        hub,
        "feed",
        DELIVERED_USAGE_PATH,
        bearer(noHealth.payload.token),
        frame("health.deliveries", { days: 7 }),
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await ask(
        hub,
        "feed",
        DELIVERED_USAGE_PATH,
        alice,
        frame("health.deliveries", { days: 30 }),
      )
    ).status,
  ).toBe(400);
});
