// Scope: what Work says of a repair round that failed: the reason its host
// gave, cleaned and bounded, or one plain sentence when it gave none. A
// failed round never shows the reason of the round before it.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { WorkShowReply } from "../../packages/protocol/src/contract/entry.ts";
import { exited, launch, launched } from "./hub-effects-fixture.ts";
import { asAlice, ask, frame, terms } from "./hub-viewer-requests.ts";
import { pullOnHub, readAtHead, REPO, ROUND } from "./hub-rounds-fixture.ts";

type On = Awaited<ReturnType<typeof pullOnHub>>;

const withHost = { ...asAlice, "x-jig-attempt-decline": "1" };
const asBob = { ...withHost, "x-jig-viewer": "bob@example.com" };

/** Start a round on the head that was read last and fail it with `summary`. */
async function failRound(on: On, summary?: string, more: object = {}) {
  expect(await on.offer()).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  expect(
    await on.ledger.perform(
      lease,
      { ...launch, target: { ...launch.target, workflow: "review.respond" } },
      async () => ({
        applied: { ...launched, startedAtMs: on.scratch.clock.now() },
      }),
    ),
  ).toMatchObject({ state: "running" });
  expect(
    await on.ledger.exited(lease.workId, lease.attempt, {
      ...exited,
      exitedAtMs: on.scratch.clock.now(),
    }),
  ).toMatchObject({ state: "applied" });
  const nowMs = on.scratch.clock.now();
  expect(
    await on.hub.hub.recordWorkResult({
      hostId: on.enrollment.hostId,
      id: `failed-${lease.attempt}`,
      authorityGeneration: 1,
      nowMs,
      result: {
        workId: lease.workId,
        attempt: lease.attempt,
        leaseId: lease.leaseId,
        idempotencyKey: `failed-${lease.attempt}`,
        resultKind: "terminal",
        outcome: "failed",
        evidenceRevision: lease.evidenceRevision,
        completedAtMs: nowMs,
        ...(summary === undefined ? {} : { summary }),
        ...more,
      },
    }),
  ).toMatchObject({ ok: true });
  return lease.attempt;
}

async function shown(on: On, headers: Record<string, string> = withHost) {
  const { status, payload } = await ask(
    on.hub,
    "feed",
    "/feed/work/show",
    headers,
    frame("work.show", { workId: ROUND }),
  );
  expect(status).toBe(200);
  return (payload as unknown as WorkShowReply["payload"]).row;
}

async function roundOnHub() {
  const on = await pullOnHub();
  await on.hub.admin.allowViewer({
    ...terms,
    repositories: [REPO],
    capabilities: ["work.read", "fleet.read"],
    fleetScope: "all",
  });
  await on.hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob@example.com",
    repositories: [REPO],
  });
  await on.read({ "thread-1": 1 });
  return on;
}

test.each([
  "The patch changes nothing",
  "internal-defect: the checkout had no branch",
  "The harness ended without an answer",
])(
  "a failed repair round shows the reason its host gave (%s)",
  async (reason) => {
    await using on = await roundOnHub();
    const attempt = await failRound(on, reason);
    const row = await shown(on);
    expect(row.attemptDecline).toBe(reason);
    expect(row.reason).toStartWith(`Repair round ${attempt} (`);
    expect(row.reason).toContain(" failed and gave a reason.");
    // A client that cannot show the reason still reads that there is one.
    const older = await shown(on, { ...asAlice });
    expect(older).not.toHaveProperty("attemptDecline");
    expect(older.reason).toContain(" failed and gave a reason.");
    const other = await shown(on, asBob);
    expect(other).not.toHaveProperty("attemptDecline");
    expect(JSON.stringify(other)).not.toContain(reason);
  },
);

test("a failed round's reason is shortened and cleaned like an agent's decline", async () => {
  await using on = await roundOnHub();
  const words = "**Needs a decision** <b>first</b> [file](https://example.com)";
  await failRound(on, `${words}\x1b[31m\n\u202e${"x".repeat(600)}`);
  const row = await shown(on);
  expect(row.attemptDecline).toBe(`${words}  ${"x".repeat(600)}`.slice(0, 512));
});

test.each([undefined, "", " \n "])(
  "a repair round that failed without a reason says so plainly (%p)",
  async (summary) => {
    await using on = await roundOnHub();
    const attempt = await failRound(on, summary);
    const row = await shown(on);
    expect(row).not.toHaveProperty("attemptDecline");
    expect(row.reason).toStartWith(`Repair round ${attempt} (`);
    expect(row.reason).toContain(" failed and gave no reason.");
    expect((await shown(on, asBob)).reason).toStartWith(
      `Repair round ${attempt} ended.`,
    );
  },
);

test("a failed round never shows the reason of the round before it", async () => {
  await using on = await roundOnHub();
  const first = await failRound(on, "The patch changes nothing");
  expect((await shown(on)).attemptDecline).toBe("The patch changes nothing");
  await on.read({ "thread-1": 1 }, readAtHead("b".repeat(40)));
  const second = await failRound(on);
  expect(second).toBeGreaterThan(first);
  const row = await shown(on);
  expect(row).not.toHaveProperty("attemptDecline");
  expect(JSON.stringify(row)).not.toContain("changes nothing");
  expect(row.reason).toContain(`Repair round ${second} (`);
  expect(row.reason).toContain(" failed and gave no reason.");
});

test.each(["The base branch moved", "stale-revision: the base moved"])(
  "a round whose comparison moved shows its refusal once (%s)",
  async (moved) => {
    await using on = await roundOnHub();
    await failRound(on, moved, { roundComparisonMoved: true });
    const row = await shown(on);
    expect(row).not.toHaveProperty("attemptDecline");
    expect(row.reason).toStartWith(moved);
  },
);

test("a reason cut in the middle of a character still ends its round", async () => {
  await using on = await roundOnHub();
  await failRound(on, `${"x".repeat(511)}\u{1f600} and more`);
  expect((await shown(on)).attemptDecline).toBe("x".repeat(511));
});

test("a failed round recorded before reasons were kept reads as before", async () => {
  await using on = await roundOnHub();
  const attempt = await failRound(on, "The patch changes nothing");
  {
    // An earlier Hub kept nothing of these words.
    using db = new Database(on.hub.config.databasePath);
    db.run(
      "UPDATE attempt SET proposal=NULL WHERE work_id=? AND attempt_no=?",
      [ROUND, attempt],
    );
  }
  const row = await shown(on);
  expect(row).not.toHaveProperty("attemptDecline");
  expect(row.reason).toStartWith(`Repair round ${attempt} (`);
  expect(row.reason).toContain(" ended: failed.");
  expect(row.reason).not.toContain("gave no reason");
});
