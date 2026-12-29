// The issue whose try came back after a person dispatched it: the endings that
// make it a pickup again without the label, and what ends that.
import { expect, test } from "bun:test";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { LAPSE_GRACE_MS } from "../../packages/hub/src/storage/lapse.ts";
import {
  accepted,
  assignment,
  branch,
  trusted,
} from "./hub-storage-fixture.ts";
import {
  type Fixture,
  offerToRunner,
  open,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

const PARTITION = "tracker:tracker";
const ITEM = '["team","item"]';
const WORK = "issue:tracker:team:item";
const LEASE_MS = 1_000;

const candidates = (hub: RecoveredHubStorage, label?: string) =>
  hub
    .pickupWork({
      partition: PARTITION,
      repositoryIds: ["team"],
      label,
      workIdOf: () => WORK,
    })
    .issues.map(({ workId, dispatched, remaining }) => ({
      workId,
      dispatched,
      remaining,
    }));
const RETURNED = [{ workId: WORK, dispatched: true, remaining: 1 }];

/** A Hub with one open issue without a label, and offers of it to one host. */
async function world(f: Fixture) {
  let nowMs = 220;
  let hub = await open(f, { now: () => nowMs });
  // The grants and the source of the fixture's own work.
  await offerToRunner(hub, runner, 10_000_000);
  let read = 1;
  async function observe(facts: object = {}) {
    read += 1;
    expect(
      await hub.recordSourceObservation({
        ...trusted,
        kind: "tracker",
        observation: {
          sourceInstanceId: "tracker",
          namespace: "team",
          itemId: "item",
          sourceRevision: read,
          observedAtMs: nowMs,
          state: "open",
          closedAtMs: null,
          issueLabels: [],
          ...facts,
        },
      }),
    ).toEqual(accepted);
    const position = hub.nextSourceInvalidation(PARTITION);
    if (!position) throw new TypeError("expected the recorded read");
    expect(await hub.applySourceInvalidation(position)).toEqual(accepted);
    expect(await hub.confirmSourceInvalidation(position, nowMs)).toEqual(
      accepted,
    );
    return position;
  }
  let position = await observe();
  let attempt = 0;
  return {
    get hub() {
      return hub;
    },
    async observe(facts?: object) {
      position = await observe(facts);
    },
    async restart() {
      const { fence } = hub;
      hub[Symbol.dispose]();
      hub = await open(f, { now: () => nowMs, expectedFence: fence });
    },
    /** Offer the issue and let the host claim it. */
    async start(automatic?: true) {
      attempt += 1;
      const offerId = `offer-${attempt}`;
      expect(
        await hub.recordWorkOffer({
          ...runner,
          workId: WORK,
          offerId,
          target: JSON.stringify([PARTITION, ITEM]),
          evidenceRevision: 1,
          evaluation: attempt,
          remaining: 1,
          expiresAtMs: nowMs + 500,
          targets: [
            { ...branch, ref: `refs/heads/issue-${attempt}` },
            { ...assignment, itemId: "of-the-issue" },
          ],
          inputs: [position],
          ...(automatic ? { automatic } : {}),
        }),
      ).toMatchObject({ ok: true });
      expect(
        await hub.claimWork({
          ...runner,
          workId: WORK,
          expectedEvidenceRevision: 1,
          evaluationGeneration: attempt,
          authorityGeneration: 1,
          id: `claim-${attempt}`,
          idempotencyKey: `claim-${attempt}`,
          offerId,
          leaseId: `lease-${attempt}`,
          nowMs,
          expiresAtMs: nowMs + LEASE_MS,
        }),
      ).toMatchObject({ ok: true, value: { attempt } });
    },
    launch() {
      f.db.run(
        `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,
          target_body,digest,expires_ms,status,evidence,consumed_ms)
          VALUES ('work',?,?,?,?,'launch','{"workflow":"pickup"}','digest',900,'settled','{}',220)`,
        [`launch-${attempt}`, WORK, attempt, String(attempt).repeat(32)],
      );
    },
    async end(reason: string) {
      if (reason === "lease-lapsed") {
        nowMs += LEASE_MS + LAPSE_GRACE_MS;
        expect(await hub.lapseAttempts()).toMatchObject({
          value: [{ workId: WORK, attempt }],
        });
        return;
      }
      expect(
        await hub.releaseLease({
          ...runner,
          id: `end-${attempt}`,
          idempotencyKey: `end-${attempt}`,
          authorityGeneration: 1,
          workId: WORK,
          attempt,
          leaseId: `lease-${attempt}`,
          reason,
          nowMs,
        }),
      ).toMatchObject({ ok: true });
    },
    async retry() {
      const decided = await hub.decideViewerWork(
        `retry-${attempt}`,
        (rows) => ({
          value: rows.record({
            action: "retry",
            principalId: "alice",
            principalKind: "human",
            key: `retry-${attempt}`,
            payloadDigest: "digest",
            requestId: `retry-${attempt}`,
            requestRevision: 1,
            workId: WORK,
            repoId: "sample/widgets",
            attempt,
            arguments: { attempt },
            reason: null,
            outcome: {},
          }),
          keep: true,
        }),
      );
      expect(decided).toEqual({ ok: true, value: undefined });
    },
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}

test.each([
  ["host-shutdown", false],
  ["host-shutdown", true],
  ["lease-lapsed", false],
  ["lease-lapsed", true],
  ["tracker-rate-limited", false],
  ["source-ineligible", false],
  ["runner-budget-exhausted", false],
  ["runner-budget-exhausted", true],
  ["runner-tool-unavailable", true],
] as const)(
  "a dispatched issue is a pickup again after %s (launched: %s), also after a restart",
  async (reason, launched) => {
    using f = recoveryFixture();
    using w = await world(f);
    await w.start();
    if (launched) w.launch();
    expect(candidates(w.hub, "pickup")).toEqual([]);
    await w.end(reason);
    expect(candidates(w.hub, "pickup")).toEqual(RETURNED);
    await w.restart();
    expect(candidates(w.hub, "pickup")).toEqual(RETURNED);
    // Also where the Hub has no pickup label at all.
    expect(candidates(w.hub)).toEqual(RETURNED);
  },
);

test.each([
  ["refused-before-launch", false],
  ["runner-tool-unavailable", false],
  ["source-ineligible", true],
  ["tracker-rate-limited", true],
  ["stopped", true],
  ["failed", true],
] as const)(
  "a dispatched issue whose try is spent by %s (launched: %s) waits for a person",
  async (reason, launched) => {
    using f = recoveryFixture();
    using w = await world(f);
    await w.start();
    if (launched) w.launch();
    await w.end(reason);
    expect(candidates(w.hub, "pickup")).toEqual([]);
    // A try that a person grants is theirs to dispatch.
    await w.retry();
    expect(candidates(w.hub, "pickup")).toEqual([]);
  },
);

test("the tries that follow a dispatch by themselves come back as well, up to the limits", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  await w.start();
  await w.end("tracker-rate-limited");
  for (const reason of [
    "tracker-rate-limited",
    "source-ineligible",
    "source-ineligible",
    "lease-lapsed",
  ]) {
    await w.start(true);
    await w.end(reason);
    expect(candidates(w.hub, "pickup")).toEqual(RETURNED);
  }
  // The issue has one try back for a machine that went away or shut down.
  await w.start(true);
  await w.end("host-shutdown");
  expect(candidates(w.hub, "pickup")).toEqual([]);
});

// After its launch, the second end spends the try as well.
test.each(["failed", "source-ineligible"])(
  "a dispatch from before an attempt that spent its try by %s starts nothing later",
  async (reason) => {
    using f = recoveryFixture();
    using w = await world(f);
    await w.start();
    w.launch();
    await w.end(reason);
    await w.retry();
    // The label gave this one, and is gone now.
    await w.start(true);
    await w.end("tracker-rate-limited");
    expect(candidates(w.hub, "pickup")).toEqual([]);
    // The dispatch of a person counts again.
    await w.start();
    await w.end("tracker-rate-limited");
    expect(candidates(w.hub, "pickup")).toEqual(RETURNED);
  },
);

test("an issue that only the label started is no pickup without it", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  expect(candidates(w.hub, "pickup")).toEqual([]);
  await w.start(true);
  await w.end("lease-lapsed");
  expect(candidates(w.hub, "pickup")).toEqual([]);
  await w.observe({ issueLabels: ["pickup"] });
  expect(candidates(w.hub, "pickup")).toEqual([
    { workId: WORK, dispatched: undefined, remaining: 1 },
  ]);
});

test("closing the issue ends its dispatch, also when it is reopened", async () => {
  using f = recoveryFixture();
  using w = await world(f);
  await w.start();
  await w.end("lease-lapsed");
  await w.observe({ title: "Another title" });
  expect(candidates(w.hub, "pickup")).toEqual(RETURNED);
  await w.observe({ state: "closed", closedAtMs: 230 });
  expect(candidates(w.hub, "pickup")).toEqual([]);
  await w.observe();
  expect(candidates(w.hub, "pickup")).toEqual([]);
  // The label starts it as any other issue.
  await w.observe({ issueLabels: ["pickup"] });
  expect(candidates(w.hub, "pickup")).toEqual([
    { workId: WORK, dispatched: undefined, remaining: 1 },
  ]);
});
