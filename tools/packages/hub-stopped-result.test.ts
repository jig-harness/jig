// Scope: what Work says of a finished result that a change of its issue
// stopped: the Hub names the change, for the host only learns that the facts
// moved. What stops a result is in hub-edit-keeps-result.test.ts.
import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import {
  type PublicationRefusalCode,
  publicationRefusals,
} from "../../packages/protocol/src/publication-preview.ts";
import { openClaimWorld } from "./hub-linear-claim-world.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import {
  deliver,
  LEASE,
  PARTITION,
  stop,
  TARGET,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import {
  absentIssue,
  PULL,
  refused as denied,
  REFRESHED,
} from "./hub-read-fixture.ts";
import { merged, openTakeover, PULL_WORK } from "./hub-takeover-fixture.ts";
import {
  CLOSED,
  edit,
  issueLabels as labels,
  startedAttempt,
} from "./hub-edited-issue-fixture.ts";

type Attempt = Awaited<ReturnType<typeof startedAttempt>>;

/** The host gives up, as the publisher words it. */
async function giveUp(
  { offers, evidenceRevision }: Attempt,
  code: PublicationRefusalCode = "issue-changed",
) {
  const { hub, host, scratch } = offers;
  const nowMs = scratch.clock.now();
  expect(
    await hub.hub.recordWorkResult({
      hostId: host.state.read()?.hostId ?? "",
      id: "end",
      authorityGeneration: 1,
      nowMs,
      result: {
        workId: WORK_ID,
        attempt: 1,
        leaseId: LEASE,
        idempotencyKey: "end",
        resultKind: "terminal",
        outcome: "refused",
        evidenceRevision,
        summary: publicationRefusals[code],
        completedAtMs: nowMs,
      },
    }),
  ).toMatchObject({ ok: true });
}

const shown = ({ offers }: Attempt) =>
  offers.hub.hub.workItem(WORK_ID, [String(REPO_ID)]);

const read = ({ offers }: Attempt) =>
  offers.reads.refresher.refresh(
    { partition: PARTITION, target: TARGET },
    AbortSignal.timeout(5_000),
  );

test.each([
  ["closed", CLOSED, "issue-closed"],
  ["held by a label", { labels: labels("ready", "jig:hold") }, "issue-held"],
  ["unmarked", { labels: labels("area:docs") }, "issue-unmarked"],
] as const)(
  "a result whose issue was %s publishes nothing and says so",
  async (_, fields, code) => {
    await using attempt = await startedAttempt();
    await edit(attempt.offers, fields);
    expect(await attempt.push()).toMatchObject({ code: "stale-revision" });
    await giveUp(attempt);
    expect(attempt.opens()).toBe(0);
    const reason = publicationRefusals[code];
    expect(shown(attempt)).toMatchObject({
      attempt: { publicationRefusal: reason },
      refusalHold: { reason },
    });
  },
);

test.each([
  ["is gone", () => absentIssue, "issue-hidden"],
  [
    "is out of the Hub's rights",
    () => denied("access-missing"),
    "issue-hidden",
  ],
  ["cannot be read now", () => denied("quota-wait"), "issue-unread"],
] as const)(
  "a result whose issue %s publishes nothing and says so",
  async (_, answer, code) => {
    await using attempt = await startedAttempt();
    attempt.offers.reads.answer("JigIssue", answer);
    await deliver(attempt.offers);
    await read(attempt);
    expect(await attempt.push()).toMatchObject({ code: "stale-revision" });
    await giveUp(attempt);
    expect(attempt.opens()).toBe(0);
    expect(shown(attempt)?.refusalHold?.reason).toBe(publicationRefusals[code]);
  },
);

test("a start from the dashboard that was withdrawn is named", async () => {
  await using attempt = await startedAttempt("from-dashboard");
  await edit(attempt.offers, { labels: labels("ready", "from-dashboard") });
  await edit(attempt.offers, {});
  await giveUp(attempt);
  expect(shown(attempt)?.refusalHold?.reason).toBe(
    publicationRefusals["issue-unmarked"],
  );
});

test.each([
  [
    "the settings after an edit",
    { title: "A clearer title" },
    "hold-settings-invalid",
  ],
  ["a close", CLOSED, "issue-closed"],
] as const)(
  "with invalid hold-label settings, %s is named as what stopped the result",
  async (_, fields, code) => {
    await using attempt = await startedAttempt();
    const { hub, scratch } = attempt.offers;
    await edit(attempt.offers, fields);
    await hub.hub.recordRepoHoldLabels(
      String(REPO_ID),
      null,
      scratch.clock.now(),
    );
    expect(await attempt.push()).toMatchObject({ code: "stale-revision" });
    await giveUp(attempt);
    expect(shown(attempt)?.refusalHold?.reason).toBe(publicationRefusals[code]);
  },
);

test("a change that no longer stops the result is not named", async () => {
  await using attempt = await startedAttempt();
  await edit(attempt.offers, CLOSED);
  await edit(attempt.offers, { title: "A clearer title" });
  await giveUp(attempt);
  expect(shown(attempt)?.refusalHold?.reason).toBe(
    publicationRefusals["issue-changed"],
  );
});

test("a refusal for another reason keeps it, although the issue was closed too", async () => {
  await using attempt = await startedAttempt();
  await edit(attempt.offers, CLOSED);
  await giveUp(attempt, "base-changed");
  expect(shown(attempt)?.refusalHold?.reason).toBe(
    publicationRefusals["base-changed"],
  );
});

test("a follow-up whose pull request cannot be read names no issue", async () => {
  await using on = await openTakeover();
  await on.takeOver();
  await on.read({ more: merged });
  expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  on.reads.answer("JigPullReadiness", () => denied("access-missing"));
  expect(await on.reads.refresher.refresh(PULL)).not.toEqual(REFRESHED);
  const nowMs = on.scratch.clock.now();
  expect(
    await on.store().recordWorkResult({
      hostId: on.host().hostId,
      id: "end",
      authorityGeneration: 1,
      nowMs,
      result: {
        ...lease,
        idempotencyKey: "end",
        resultKind: "terminal",
        outcome: "refused",
        summary: publicationRefusals["issue-changed"],
        completedAtMs: nowMs,
      },
    }),
  ).toMatchObject({ ok: true });
  expect(
    on.store().workItem(PULL_WORK, [String(REPO_ID)])?.refusalHold?.reason,
  ).toBe(publicationRefusals["issue-changed"]);
});

test.each(["hold", "stop"] as const)(
  "a person's %s stops the result and stands on the work item",
  async (action) => {
    await using attempt = await startedAttempt();
    expect((await stop(attempt.offers, WORK_ID, action)).ok).toBe(true);
    expect(await attempt.push()).not.toMatchObject({ state: "applied" });
    expect(attempt.opens()).toBe(0);
    expect(JSON.stringify(shown(attempt))).toContain(`"${action}"`);
  },
);

test("a Linear issue that a person took back from its claim is named", async () => {
  await using world = await openClaimWorld();
  const { offer, grant } = await world.host.claimNewest();
  await world.host.ports.linear?.claim(
    offer,
    grant,
    AbortSignal.timeout(20_000),
  );
  await world.pollLinear();
  Object.assign(world.issue, {
    assignee: { id: "user-p", displayName: "A person" },
    updatedAt: "2026-12-20T12:00:00.000Z",
  });
  await world.pollLinear();
  const { workId, attempt, leaseId, evidenceRevision } = grant;
  const nowMs = Temporal.Now.instant().epochMilliseconds;
  expect(
    await world.storage.recordWorkResult({
      hostId: world.storage.enrollments()[0]?.hostId ?? "",
      id: "end",
      authorityGeneration: grant.authorityGeneration,
      nowMs,
      result: {
        workId,
        attempt,
        leaseId,
        idempotencyKey: "end",
        resultKind: "terminal",
        outcome: "refused",
        evidenceRevision,
        summary: publicationRefusals["issue-changed"],
        completedAtMs: nowMs,
      },
    }),
  ).toMatchObject({ ok: true });
  expect(
    world.storage.workItem(workId, [String(REPO_ID)])?.refusalHold?.reason,
  ).toBe(publicationRefusals["issue-reassigned"]);
}, 30_000);
