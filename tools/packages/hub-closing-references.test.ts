// Scope: which issues wait for a pull request that may close them, when the
// list of what it closes is cut, breaks off or cannot be read, and what ends
// that wait.
import { strict as assert } from "node:assert";
import { expect, spyOn, test } from "bun:test";
import { FORGE, OWNER_ID, REPO_ID } from "./hub-intake-fixture.ts";
import { openPickups, workId } from "./hub-pickups-fixture.ts";
import {
  ISSUE_WORK,
  NUMBER,
  openTakeover,
  REPO,
} from "./hub-takeover-fixture.ts";
import {
  issueAnswer,
  list,
  notFound,
  outage,
  PULL,
  pullAnswer,
  pullsAnswer,
  REFRESHED,
  refused,
  success,
} from "./hub-read-fixture.ts";

type On = Awaited<ReturnType<typeof openTakeover>>;
type Fields = Record<string, unknown>;

const refusal = (code: string) => expect.objectContaining({ code });
const closes = (number: number) => ({
  number,
  repository: { databaseId: REPO_ID },
});
const closing = (nodes: readonly unknown[], next?: string) => ({
  closingIssuesReferences: list(nodes, next),
});
const CUT = closing([closes(12)], "more");
const OTHERS = Array.from({ length: 64 }, (_, index) => closes(100 + index));
/** What the issue itself says of the pull request that closes it. */
const closedBy = (state = "OPEN") => ({
  closedByPullRequestsReferences: list([{ ...closes(NUMBER), state }]),
});
const UNREADABLE = { closedByPullRequestsReferences: { nodes: null } };
const other = { repo: REPO, number: "13" };
const OTHER_WORK = `issue:${FORGE}:${REPO_ID}:13`;

/** Issue 12 says this of its own closing pull requests, any other one nothing. */
const issueSays = ({ reads }: On, fields: Fields) =>
  reads.answer("JigIssue", ({ variables: { number } }) =>
    issueAnswer({ number, ...(number === 12 ? fields : {}) }),
  );
const readPull = ({ reads }: On) => reads.refresher.refresh(PULL);
const due = ({ reads }: On) =>
  reads.refresher.refreshPending(PULL.partition, { limit: 5 });
const asked = ({ reads }: Pick<On, "reads">) =>
  reads.requests.map(({ operation }) => operation);

/** News of the pull request, as a webhook leaves it. */
const heard = async (on: Pick<On, "hub" | "scratch">, identity: string) =>
  expect(
    await on.hub.hub.recordWebhookDelivery({
      ...PULL,
      authenticatedIdentity: identity,
      bodyDigest: `sha256:${"d".repeat(64)}`,
      receivedAtMs: on.scratch.clock.now(),
    }),
  ).toMatchObject({ ok: true });

/** The host has an offer of issue 12 in hand; answers how its claim ends. */
async function offerInHand(on: On) {
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
  const { events } = await on.feed.poll(null, { takenOverPulls: true });
  const offered = events.at(-1);
  assert(offered?.kind === "work.offered");
  const { offerId, evidenceRevision, evaluationGeneration } = offered.payload;
  return () => {
    const nowMs = on.scratch.clock.now();
    return on.store().claimWork({
      ...on.host(),
      offerId,
      workId: ISSUE_WORK,
      expectedEvidenceRevision: evidenceRevision,
      evaluationGeneration,
      authorityGeneration: 1,
      id: `claim-${nowMs}`,
      leaseId: "a".repeat(32),
      nowMs,
      expiresAtMs: nowMs + 600_000,
    });
  };
}

test("the issue that a cut list shows is neither offered nor claimed nor tried again", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  const claim = await offerInHand(on);
  on.reads.answer("JigPull", () => pullAnswer(CUT));
  on.reads.answer("JigPullClosing", () => refused("invalid-reply"));
  expect(await readPull(on)).toEqual(REFRESHED);
  expect(await claim()).toMatchObject({ ok: false, code: "stale-evidence" });
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
});

test("a person's retry waits while a cut list shows its issue", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  await on.dispatch();
  const lease = await on.claim(ISSUE_WORK);
  assert(typeof lease === "object", String(lease));
  expect(await on.end(lease, "failed")).toMatchObject({ ok: true });
  on.reads.answer("JigPull", () => pullAnswer(CUT));
  expect(await readPull(on)).toEqual(REFRESHED);
  let code: unknown;
  await on.store().decideViewerWork("retry-cut-list", (rows) => {
    code = rows.record({
      requestId: "retry-cut-list",
      key: "retry-cut-list",
      principalId: "owner",
      principalKind: "human",
      workId: ISSUE_WORK,
      attempt: null,
      action: "retry",
      requestRevision: 1,
      repoId: REPO,
      arguments: { attempt: 1 },
      reason: null,
      payloadDigest: `sha256:${"0".repeat(64)}`,
      outcome: { ok: true },
    });
    return { keep: code === undefined, value: true };
  });
  expect(code).toMatchObject({ code: "pull-open" });
});

test("an issue behind 64 others is found on the next page", async () => {
  await using on = await openTakeover();
  issueSays(on, {});
  await on.seedIssue();
  on.reads.answer("JigPull", () => pullAnswer(closing(OTHERS, "more")));
  on.reads.answer("JigPullClosing", ({ variables }) =>
    pullAnswer(
      variables.closing ? closing([closes(12)]) : closing(OTHERS, "second"),
    ),
  );
  expect(await readPull(on)).toEqual(REFRESHED);
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  // The whole list is known, so no other issue waits, and nothing is due.
  expect(await on.dispatch(other)).toMatchObject({ workId: OTHER_WORK });
  on.scratch.advance(3_600_000);
  expect(await due(on)).toEqual([]);
});

/** Ways in which GitHub does not say every issue that the pull closes. */
const HIDDEN: Record<string, (on: On) => void> = {
  "an outage on its first page": ({ reads }) =>
    reads.answer("JigPull", () => outage),
  "an outage on its second page": ({ reads }) => {
    reads.answer("JigPull", () => pullAnswer(closing(OTHERS, "more")));
    reads.answer("JigPullClosing", () => outage);
  },
  "a member that cannot be read": ({ reads }) =>
    reads.answer("JigPull", () => pullAnswer(closing([closes(14), null]))),
  "a list without its members": ({ reads }) =>
    reads.answer("JigPull", () =>
      pullAnswer({ closingIssuesReferences: null }),
    ),
  "a list past the page limit": ({ reads }) => {
    reads.answer("JigPull", () => pullAnswer(closing(OTHERS, "more")));
    reads.answer("JigPullClosing", ({ variables }) =>
      pullAnswer(closing([closes(14)], `${variables.closing ?? ""}+`)),
    );
  },
};

for (const [how, hide] of Object.entries(HIDDEN))
  test(`after ${how}, only the issues that the pull request may close wait`, async () => {
    await using on = await openTakeover();
    await on.seedIssue();
    const claim = await offerInHand(on);
    hide(on);
    await readPull(on);
    expect(await claim()).toMatchObject({ ok: false });
    on.scratch.advance(80_000);
    // An outage opened the breaker, which answers for every read until then.
    if (how.startsWith("an outage")) await on.reads.recover();
    // Before it refuses, the Hub asks the pull request itself once more.
    on.reads.answer("JigPullReadiness", () => refused("invalid-reply"));
    issueSays(on, closedBy());
    await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
    expect(await on.dispatch(other)).toMatchObject({ workId: OTHER_WORK });
    // The issue's own list may be cut as well. That concerns this issue alone.
    // A person's dispatch goes past that, and says so.
    issueSays(on, UNREADABLE);
    expect(await on.dispatch()).toMatchObject({
      workId: ISSUE_WORK,
      unreadPulls: expect.stringContaining(`${REPO}#${NUMBER}`),
    });
    issueSays(on, closedBy("CLOSED"));
    await on.seedIssue();
    // The first offer still stands, and now the host may take it.
    expect(await on.claim(ISSUE_WORK)).toMatchObject({ workId: ISSUE_WORK });
  });

test("a page without a usable cursor keeps the issues it shows", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  const pageInfo = { hasNextPage: true, endCursor: null };
  on.reads.answer("JigPull", () => pullAnswer(closing(OTHERS, "more")));
  on.reads.answer("JigPullClosing", () =>
    pullAnswer({ closingIssuesReferences: { nodes: [closes(12)], pageInfo } }),
  );
  expect(await readPull(on)).toEqual(REFRESHED);
  // The issue does not know of it, yet what the pull request showed counts.
  on.scratch.advance(1);
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
});

test("an issue read in the millisecond of the failure is read again", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  const inTheWay = () => on.store().linkedPullsInTheWay(ISSUE_WORK);
  on.reads.answer("JigPull", () => refused("invalid-reply"));
  await readPull(on);
  await on.seedIssue();
  expect(inTheWay()).toMatchObject([{ number: NUMBER, doubt: "older-list" }]);
  on.scratch.advance(1);
  await on.seedIssue();
  expect(inTheWay()).toEqual([]);
});

test("a stop between a read and its record leaves the pull request in doubt", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  await heard(on, "opened");
  on.reads.answer("JigPull", () => pullAnswer(CUT));
  const gone = () => Promise.reject(new Error("the process is gone"));
  using _read = spyOn(on.store(), "recordTrustedRead").mockImplementation(gone);
  using _gap = spyOn(on.store(), "recordCoverageGap").mockImplementation(gone);
  await expect(readPull(on)).rejects.toThrow("the process is gone");
  await on.hub.restart();
  expect(on.store().linkedPullsInTheWay(ISSUE_WORK)).toMatchObject([
    { number: NUMBER, current: false },
  ]);
});

test("the wait for a cut list grows over a restart, and a whole read ends it at once", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  const inTheWay = () => on.store().linkedPullsInTheWay(ISSUE_WORK).length;
  const pending = () =>
    on.store().pendingSourceRefreshes(PULL.partition, 5, on.scratch.clock.now())
      .length;
  on.reads.answer("JigPull", () => pullAnswer(closing([null])));
  await readPull(on);
  for (const minutes of [1, 2, 4]) {
    on.scratch.advance(minutes * 60_000 - 1);
    expect(pending()).toBe(0);
    // A read that something else asks for does not put the next one off.
    expect(await readPull(on)).toEqual(REFRESHED);
    on.scratch.advance(1);
    expect(pending()).toBe(1);
    expect(await due(on)).toMatchObject([{ ...PULL, result: REFRESHED }]);
  }
  expect(inTheWay()).toBe(1);
  await on.hub.restart();
  on.reads.answer("JigPull", () => pullAnswer());
  expect(await readPull(on)).toEqual(REFRESHED);
  expect(inTheWay()).toBe(0);
  on.scratch.advance(3_600_000);
  expect(pending()).toBe(0);
});

test("a failed read takes nothing back that a whole one said", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  on.reads.answer("JigPull", () => pullAnswer(closing([closes(12)])));
  expect(await readPull(on)).toEqual(REFRESHED);
  const inTheWay = (workId: string) =>
    on.store().linkedPullsInTheWay(workId).length;
  on.scratch.advance(1_000);
  on.reads.answer("JigPull", () => refused("invalid-reply"));
  await readPull(on);
  // Nothing was heard of it since, so what it closes is still known.
  expect(inTheWay(OTHER_WORK)).toBe(0);
  expect(inTheWay(ISSUE_WORK)).toBe(1);
  await heard(on, "edited");
  await readPull(on);
  expect(inTheWay(OTHER_WORK)).toBe(1);
  on.reads.answer("JigPull", () => pullAnswer(closing([null])));
  expect(await readPull(on)).toEqual(REFRESHED);
  expect(on.store().linkedPullsInTheWay(ISSUE_WORK)).toMatchObject([
    { number: NUMBER, current: true },
  ]);
});

test("a source that leaves the Hub between two pages leaves nothing of the first", async () => {
  await using on = await openTakeover();
  on.reads.answer("JigPull", () => pullAnswer(CUT));
  on.reads.answer("JigPullClosing", () => {
    spyOn(on.reads.scope, "check").mockResolvedValue({ kind: "outside" });
    return pullAnswer(closing([closes(12)]));
  });
  expect(await readPull(on)).toMatchObject({
    kind: "unread",
    reason: "outside-scope",
  });
  const { partition, target: item } = PULL;
  expect(on.store().sourceItem(partition, item)).toBeUndefined();
  expect(on.store().sourceLinks(partition, item)).toEqual([]);
});

test("only the further pages of an open pull request are read", async () => {
  await using on = await openTakeover();
  const { target: item, partition } = PULL;
  // One that reopens between two pages must not be kept as closed.
  on.reads.answer("JigPull", () => pullAnswer({ ...CUT, state: "CLOSED" }));
  expect(await readPull(on)).toEqual(REFRESHED);
  expect(asked(on)).toEqual(["JigPull"]);
  on.scratch.advance(1_000);
  on.reads.answer("JigPull", () => pullAnswer(CUT));
  on.reads.answer("JigPullClosing", () =>
    success(
      {
        repository: {
          databaseId: REPO_ID,
          nameWithOwner: "Example-Owner/Sample",
          owner: { databaseId: OWNER_ID },
          pullRequest: null,
        },
      },
      notFound("repository", "pullRequest"),
    ),
  );
  expect(await readPull(on)).toMatchObject({ reason: "source-moved" });
  expect(on.store().sourceItem(partition, item)?.state).toBe("closed");
});

test("a pull request that no longer lands keeps no issue waiting", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  for (const state of ["CLOSED", "MERGED"]) {
    on.scratch.advance(1_000);
    on.reads.answer("JigPull", () => pullAnswer({ ...closing([null]), state }));
    expect(await readPull(on)).toEqual(REFRESHED);
    expect(on.store().linkedPullsInTheWay(ISSUE_WORK)).toEqual([]);
  }
  // A merge is final, whatever is heard of it later.
  await heard(on, "comment");
  on.reads.answer("JigPull", () => refused("invalid-reply"));
  await readPull(on);
  expect(on.store().linkedPullsInTheWay(ISSUE_WORK)).toEqual([]);
});

test("an automatic pickup reads the issue once, after the pull request had its minute", async () => {
  await using on = await openPickups();
  expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  await on.change(12);
  on.scratch.advance(1);
  on.reads.answer("JigPull", () => pullAnswer(closing([null])));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  const issueReads = () =>
    asked(on).filter((operation) => operation === "JigIssue").length;
  const before = issueReads();
  await on.evaluate();
  expect(await on.offered()).toEqual([]);
  expect(issueReads()).toBe(before);
  on.scratch.advance(60_000);
  await on.evaluate();
  expect(await on.offered()).toEqual([workId(12)]);
  expect(issueReads()).toBe(before + 1);
});

test("a whole list costs no further request", async () => {
  await using on = await openPickups();
  expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  await on.change(12);
  await on.change(13);
  await heard(on, "opened");
  on.reads.answer("JigPull", () => pullAnswer(closing([closes(13)])));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  await on.evaluate();
  expect(await on.offered()).toEqual([workId(12)]);
  expect(asked(on)).toEqual(["JigIssue", "JigIssue", "JigPull", "JigBase"]);
});

test("a sweep that ends early keeps the issues of each reopened pull request waiting", async () => {
  await using on = await openTakeover();
  const { reads } = on;
  // Of 7 only a part is known; 8 closes issue 13 and nothing else.
  reads.answer("JigPull", ({ variables: { number } }) =>
    pullAnswer({
      ...(number === NUMBER ? CUT : closing([closes(13)])),
      number,
      state: "CLOSED",
    }),
  );
  await readPull(on);
  await reads.refresher.refresh({ ...PULL, target: '["pull",8]' });
  const inTheWay = (workId: string) => on.store().linkedPullsInTheWay(workId);
  expect([inTheWay(ISSUE_WORK), inTheWay(OTHER_WORK)]).toEqual([[], []]);
  // A spent quota ends the sweep at the first of them.
  reads.answer("JigOpenPulls", () => pullsAnswer([NUMBER, 8]));
  reads.answer("JigPull", () => refused("quota-wait"));
  const sweep = {
    scope: { kind: "pulls" },
    refreshOpen: new Set<string>(),
  } as const;
  expect(
    await reads.scanner.scan({ partition: PULL.partition, ...sweep }),
  ).toMatchObject({ reason: "quota-wait" });
  expect(inTheWay(ISSUE_WORK)).toMatchObject([{ number: NUMBER }]);
  expect(inTheWay(OTHER_WORK)).toContainEqual(
    expect.objectContaining({ number: 8 }),
  );
});

test("a sweep that stopped before its first read completes after a restart", async () => {
  await using on = await openTakeover();
  const { reads } = on;
  const numbers = [NUMBER, 8, 9, 10];
  for (const operation of ["JigOpenPulls", "JigPulls"])
    reads.answer(operation, () => pullsAnswer(numbers));
  reads.answer("JigPull", () => refused("quota-wait"));
  const sweep = () =>
    reads.scanner.scan({
      partition: PULL.partition,
      scope: { kind: "pulls" },
      readOpen: true,
    });
  expect(await sweep()).toMatchObject({ reason: "quota-wait" });
  await on.hub.restart();
  on.scratch.advance(300_000);
  reads.answer("JigPull", ({ variables: { number } }) =>
    pullAnswer({ number }),
  );
  expect(await sweep()).toMatchObject({ kind: "completed" });
  for (const number of numbers)
    expect(
      on.store().sourceItem(PULL.partition, `["pull",${number}]`),
    ).toMatchObject({ state: "open" });
});

for (const [how, own] of Object.entries({
  names: closedBy(),
  "cannot list": UNREADABLE,
}))
  test(`an issue that ${how} a pull request of an unreadable repository starts after it is closed`, async () => {
    await using on = await openPickups();
    expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
    await heard(on, "opened");
    on.reads.answer("JigPull", () => refused("access-missing"));
    await on.reads.refresher.refresh(PULL);
    on.scratch.advance(1);
    await on.change(12, own);
    const issueReads = () =>
      asked(on).filter((operation) => operation === "JigIssue").length;
    const before = issueReads();
    const passes = async (minutes: number) => {
      for (let minute = 0; minute < minutes; minute++) {
        on.scratch.advance(60_000);
        await on.offered();
        await on.evaluate();
      }
    };
    await passes(10);
    expect(await on.offered()).toEqual([]);
    // One read in each of the minutes 1, 3 and 7: every wait is twice as long.
    expect(issueReads() - before).toBe(3);
    on.set(12, closedBy("CLOSED"));
    await passes(10);
    expect(await on.offered()).toEqual([workId(12)]);
    expect(issueReads() - before).toBe(4);
  });

test("an issue that a cut list showed starts after its pull request closed and can't be read any more", async () => {
  await using on = await openPickups();
  expect((await on.hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  on.reads.answer("JigPull", () => pullAnswer(CUT));
  on.reads.answer("JigPullClosing", () => refused("invalid-reply"));
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  on.scratch.advance(1);
  await on.change(12, closedBy());
  on.reads.answer("JigPull", () => refused("access-missing"));
  const passes = async (minutes: number) => {
    for (let minute = 0; minute < minutes; minute++) {
      on.scratch.advance(60_000);
      await on.offered();
      await on.reads.refresher.refreshPending(PULL.partition, { limit: 5 });
      await on.evaluate();
    }
  };
  await passes(10);
  expect(await on.offered()).toEqual([]);
  on.set(12, closedBy("CLOSED"));
  await passes(20);
  expect(await on.offered()).toEqual([workId(12)]);
});

test("a person's dispatch asks the issue about a pull request that showed it and can't be read any more", async () => {
  await using on = await openTakeover();
  on.reads.answer("JigPull", () => pullAnswer(CUT));
  on.reads.answer("JigPullClosing", () => refused("invalid-reply"));
  expect(await readPull(on)).toEqual(REFRESHED);
  on.scratch.advance(1);
  issueSays(on, closedBy());
  await on.seedIssue();
  await heard(on, "closed");
  on.reads.answer("JigPull", () => refused("access-missing"));
  on.reads.answer("JigPullReadiness", () => refused("access-missing"));
  await readPull(on);
  on.scratch.advance(1);
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  issueSays(on, closedBy("CLOSED"));
  on.scratch.advance(1);
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
});
