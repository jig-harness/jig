// Scope: a person's own dispatch of an issue that a pull request may close,
// while GitHub gives neither list whole that could tell: it starts and says
// what was not read. Everything that starts by itself waits.
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { reofferDispatches } from "../../packages/hub/src/program/dispatch.ts";
import {
  issueWork,
  pickupTerms,
} from "../../packages/hub/src/program/issue-offers.ts";
import { BASE, FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { claim, ISSUE, REPO } from "./hub-offers-fixture.ts";
import {
  openPickups,
  type Pickups,
  signal,
  workId,
} from "./hub-pickups-fixture.ts";
import {
  list,
  PULL,
  pullAnswer,
  REFRESHED,
  refused,
} from "./hub-read-fixture.ts";
import { review } from "./hub-rounds-fixture.ts";

const WORK = workId(12);
const refusal = (code: string) => expect.objectContaining({ code });
const PASSED = `The Hub could not read every issue that a pull request closes, and it may close this one: ${REPO}#7.`;
/** The issue's own list with these members, of which GitHub hides one. */
const hidden = (...members: readonly unknown[]) => ({
  closedByPullRequestsReferences: list([...members, null]),
});
const PULL_7 = {
  number: 7,
  state: "OPEN",
  repository: { databaseId: REPO_ID },
};
const closesIssue = review(
  {},
  {
    closingIssuesReferences: list([
      { number: 12, repository: { databaseId: REPO_ID } },
    ]),
  },
);

/** What each read of the pull request answers, also one before a dispatch. */
const onPull = (
  { reads }: Pickups,
  answer: Parameters<typeof reads.answer>[1],
) => {
  for (const operation of ["JigPull", "JigPullReadiness"])
    reads.answer(operation, answer);
};

let deliveries = 0;
const heard = async ({ hub, scratch }: Pickups, target = PULL.target) =>
  expect(
    await hub.hub.recordWebhookDelivery({
      ...PULL,
      target,
      authenticatedIdentity: `delivery-${++deliveries}`,
      bodyDigest: `sha256:${"d".repeat(64)}`,
      receivedAtMs: scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });

/** GitHub names a pull request that can't be read, and the issue says this of
 * the pull requests that close it. */
async function openUnread(own: Record<string, unknown> = hidden()) {
  const on = await openPickups();
  expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  await heard(on);
  onPull(on, () => refused("access-missing"));
  await on.reads.refresher.refresh(PULL);
  on.scratch.advance(1);
  await on.change(12, own);
  return on;
}

test("a person's dispatch goes past a pull request that can't be read, while a pickup waits", async () => {
  await using on = await openUnread();
  for (let minute = 0; minute < 5; minute++) {
    on.scratch.advance(60_000);
    await on.offered();
    await on.evaluate();
  }
  expect(await on.offered()).toEqual([]);
  expect(await on.dispatch()).toMatchObject({
    workId: WORK,
    unreadPulls: PASSED,
  });
  // Neither a stop, the feed nor the claim refuses it again for that.
  await on.hub.restart();
  const served = await on.feed.poll(null);
  expect(served.events).toMatchObject([{ payload: { workId: WORK } }]);
  expect(await claim(on, served)).toMatchObject({ ok: true });
});

test("a dispatch that no unread pull request concerns says nothing of one", async () => {
  await using on = await openUnread({
    closedByPullRequestsReferences: list([]),
  });
  expect(await on.dispatch()).not.toHaveProperty("unreadPulls");
});

test("a person's dispatch waits for an open pull request that the issue names, also in a cut list", async () => {
  await using on = await openUnread(hidden(PULL_7));
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  on.set(12, { closedByPullRequestsReferences: list([PULL_7]) });
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  expect(await on.offered()).toEqual([]);
});

test("a dispatch reads the pull request once more, and is refused when it closes the issue", async () => {
  await using on = await openUnread();
  onPull(on, () => pullAnswer(closesIssue));
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  expect(await on.offered()).toEqual([]);
});

test("a dispatch is not claimed once the pull request turns out to close the issue", async () => {
  await using on = await openUnread();
  await on.dispatch();
  const served = await on.feed.poll(null);
  expect(served.events).toHaveLength(1);
  on.scratch.advance(1);
  onPull(on, () => pullAnswer(closesIssue));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(await claim(on, served)).toMatchObject({
    ok: false,
    code: "stale-evidence",
  });
  expect(await on.offered()).toEqual([]);
});

test("a pull request that is announced after a dispatch still holds the claim back", async () => {
  await using on = await openPickups();
  expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  await on.change(12, hidden());
  await on.dispatch();
  const served = await on.feed.poll(null);
  // Nobody was told of this one.
  await heard(on);
  expect(await claim(on, served)).toMatchObject({ code: "stale-evidence" });
});

test("a dispatch past one pull request does not go past another that is announced before the claim", async () => {
  await using on = await openUnread();
  await on.dispatch();
  const served = await on.feed.poll(null);
  // More news of the one that the person was told of changes nothing.
  on.scratch.advance(1);
  await heard(on);
  expect(await on.offered()).toEqual([WORK]);
  await heard(on, '["pull",8]');
  expect(await on.offered()).toEqual([]);
  expect(await claim(on, served)).toMatchObject({ code: "stale-evidence" });
});

test("two people who dispatch at once start the issue once", async () => {
  await using on = await openUnread();
  const both = await Promise.allSettled([
    on.dispatch(ISSUE),
    on.dispatch(ISSUE),
  ]);
  expect(both).toMatchObject([
    { status: "fulfilled", value: { unreadPulls: PASSED } },
    { status: "rejected", reason: { code: "already-offered" } },
  ]);
  const served = await on.feed.poll(null);
  expect(served.events).toHaveLength(1);
  const claims = await Promise.all([
    claim(on, served, "first"),
    claim(on, served, "second"),
  ]);
  expect(claims.filter(({ ok }) => ok)).toHaveLength(1);
  await expect(on.dispatch()).rejects.toEqual(refusal("already-claimed"));
});

test("a dispatch that the Hub makes again by itself waits for the pull request", async () => {
  await using on = await openUnread();
  await on.dispatch();
  const [event] = (await on.feed.poll(null)).events;
  const host = on.host.state.read();
  if (event?.kind !== "work.offered" || !host) throw new Error("no offer");
  expect(
    await on.hub.hub.declineOffer({
      id: "decline",
      idempotencyKey: "decline",
      hostId: host.hostId,
      boot: host.incarnation,
      offerId: event.payload.offerId,
      workId: WORK,
      reason: "tool-mismatch",
      toolRetryInMs: 1_000,
      grantRevision: event.payload.grantRevision,
      authorityGeneration: 1,
      nowMs: on.scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });
  const again = async () => {
    on.scratch.advance(60_000);
    await reofferDispatches(on.options(), on.source, signal);
    return await on.offered();
  };
  expect(on.hub.hub.declinedDispatches()).toHaveLength(1);
  expect(await again()).toEqual([]);
  on.set(12, { closedByPullRequestsReferences: list([]) });
  await again();
  expect(await again()).toEqual([WORK]);
});

test("an agent's dispatch does not go past the pull request", async () => {
  await using on = await openUnread();
  const [host] = on.hub.hub.enrollments();
  if (!host) throw new Error("no host");
  const issue = issueWork(FORGE, String(REPO_ID), "12");
  const { watermark } = on.hub.hub.captureSourceTarget(issue.source);
  const terms = pickupTerms(issue, host, {
    offerId: randomBytes(16).toString("hex"),
    watermark,
    repo: REPO,
    number: "12",
    baseBranch: "main",
    baseSha: BASE,
  });
  // The door for people refuses a service, and what else makes an offer waits.
  expect(
    await on.hub.hub.dispatchViewerWork(terms, {
      message: {
        kind: "work.dispatch",
        v: 1,
        id: "agent",
        payload: {
          workId: WORK,
          expectedEvidenceRevision: 1,
          idempotencyKey: "agent",
        },
      },
      access: {
        instanceId: "hub-test",
        principalId: "service:agent",
        principalKind: "service",
        audience: "browser",
        capabilities: ["work.read", "work.operate"],
        repositories: [REPO],
        teamIds: [],
        fleetScope: "all",
        visibleHostIds: [],
        scopeDigest: `sha256:${"0".repeat(64)}`,
        grantRevision: 1,
        grantExpiresAtMs: on.scratch.clock.now() + 60_000,
      },
      signal,
      verify: () => ({ ok: true, value: undefined }),
    }),
  ).toMatchObject({ ok: false, code: "outside-scope" });
  expect(await on.hub.hub.offerWork(terms)).toMatchObject({
    ok: false,
    code: "pull-open",
  });
  expect(await on.offered()).toEqual([]);
});
