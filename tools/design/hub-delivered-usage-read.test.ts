// Scope: the additive `health.deliveries` viewer endpoint over a real Hub: a
// reply that its contract accepts, a merge that no attempt of the Hub opened
// left out, and a viewer without Health access refused.
import { expect, test } from "bun:test";
import type { ViewerCapability } from "@jig/protocol/contract";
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

test("health.deliveries answers nobody whose access or whose records end while it reads", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "health-deliveries-races", {
    repositories: [REPO],
  });
  const tracker = "tracker:github.com";
  await hub.hub.addPartition(repoPartition("github.com", REPO.repositoryId));
  await hub.hub.addPartition(tracker);
  const grant = (capabilities: readonly ViewerCapability[]) =>
    hub.admin.allowViewer({
      viewer: ALICE,
      capabilities,
      repositories: [REPO.repoId],
      fleetScope: "all",
      lifetimeMs: 90 * DAY_MS,
      actor: "operator",
    });
  await grant(["work.read", "health.read"]);
  let alice = await browser(hub);
  const read = () =>
    ask(
      hub,
      "feed",
      DELIVERED_USAGE_PATH,
      alice,
      frame("health.deliveries", { days: 14 }),
    );
  // Runs once the figures are read and before the hub answers with them.
  let meanwhile: () => Promise<unknown> = () => Promise.resolve();
  const { readViewer } = hub.hub;
  hub.hub.readViewer = (at, run, ...rest) =>
    readViewer(
      at,
      async (storage, turn) => {
        const found = await run(storage, turn);
        await meanwhile();
        return found;
      },
      ...rest,
    );
  expect((await read()).status).toBe(200);

  meanwhile = () => hub.hub.purgeMeasurements(REPO);
  expect(await read()).toMatchObject({
    status: 503,
    payload: { code: "hub-busy" },
  });
  meanwhile = () => Promise.resolve();
  expect((await read()).status).toBe(200);

  // A record in the viewer's repository, which then moves to another one.
  const target = JSON.stringify(["1001", "12"]);
  const keep = async (repositoryId: string, observedAtMs: number) =>
    expect(
      await hub.hub.recordTrustedRead({
        captured: hub.hub.captureSourceTarget({ partition: tracker, target }),
        sourceUpdatedAtMs: observedAtMs,
        coverage: "complete",
        reads: [
          {
            kind: "tracker",
            verifiedRepositoryId: repositoryId,
            observation: {
              sourceInstanceId: "github.com",
              namespace: "1001",
              itemId: "12",
              observedAtMs,
              state: "open",
              title: "Fix the widget",
            },
          },
        ],
      }),
    ).toEqual({ ok: true, changed: true });
  const nowMs = scratch.clock.now();
  await keep(REPO.repositoryId, nowMs);
  // Work that stays in the viewer's repository takes no answer away.
  meanwhile = () => keep(REPO.repositoryId, nowMs + 1);
  expect((await read()).status).toBe(200);
  meanwhile = () => keep("67890", nowMs + 2);
  expect(await read()).toMatchObject({
    status: 503,
    payload: { code: "hub-busy" },
  });
  meanwhile = () => Promise.resolve();
  expect((await read()).status).toBe(200);

  meanwhile = () => grant(["work.read"]);
  const narrowed = await read();
  expect(narrowed.status).toBeGreaterThanOrEqual(400);
  expect(narrowed.payload).not.toHaveProperty("stages");
  meanwhile = () => Promise.resolve();
  await grant(["work.read", "health.read"]);
  alice = await browser(hub);
  expect((await read()).status).toBe(200);

  meanwhile = () =>
    hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" });
  const revoked = await read();
  expect(revoked.status).toBeGreaterThanOrEqual(400);
  expect(revoked.payload).not.toHaveProperty("stages");
});
