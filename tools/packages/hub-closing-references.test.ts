// Scope: which issues wait for a pull request that says it closes them, when
// the list of its closing references is cut, breaks off or cannot be read.
import { strict as assert } from "node:assert";
import { expect, spyOn, test } from "bun:test";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { ISSUE_WORK, openTakeover, REPO } from "./hub-takeover-fixture.ts";
import {
  absentPull,
  issueAnswer,
  list,
  PULL,
  pullAnswer,
  REFRESHED,
} from "./hub-read-fixture.ts";

const refusal = (code: string) => expect.objectContaining({ code });
const CUT_CLOSES = {
  closingIssuesReferences: list(
    [{ number: 12, repository: { databaseId: REPO_ID } }],
    "more",
  ),
};
/** The answer to a read that ended before the closing list did. */
const CUT = { kind: "unread", reason: "incomplete-read" } as const;
const HIDDEN_CLOSES = {
  closingIssuesReferences: { ...list([]), nodes: null },
};
/** What an issue says of the pull request, as the one that closes it. */
const closedBy = (state = "OPEN") => ({
  closedByPullRequestsReferences: list([
    { number: 7, state, repository: { databaseId: REPO_ID } },
  ]),
});

test("the issue a cut closing list shows still waits for the open pull request", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  // The next page names itself as the one after it.
  on.reads.answer("JigPull", () => pullAnswer(CUT_CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toMatchObject(CUT);
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
});

test("a cut closing list is read over its pages before the issue can start", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  on.reads.answer("JigPull", ({ variables }) =>
    pullAnswer({
      closingIssuesReferences: list(
        [
          {
            number: !variables.closing ? 13 : 12,
            repository: { databaseId: REPO_ID },
          },
        ],
        !variables.closing ? "more" : undefined,
      ),
    }),
  );
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
});

test("an issue past the first 64 closing references still waits for the open pull request", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  const others = Array.from({ length: 64 }, (_, index) => ({
    number: 100 + index,
    repository: { databaseId: REPO_ID },
  }));
  on.reads.answer("JigPull", ({ variables }) =>
    pullAnswer({
      closingIssuesReferences: !variables.closing
        ? list(others, "more")
        : list([{ number: 12, repository: { databaseId: REPO_ID } }]),
    }),
  );
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
});

test("a closing list whose next page breaks keeps the issue it showed and stays due", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  on.reads.answer("JigPull", ({ variables }) =>
    variables.closing
      ? { kind: "refused", code: "invalid-reply" }
      : pullAnswer(CUT_CLOSES),
  );
  expect(await on.reads.refresher.refresh(PULL)).toMatchObject({
    kind: "unread",
    reason: "invalid-reply",
  });
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
});

test("a closing list longer than the pages one read takes keeps the issues it showed and stays due", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  on.reads.answer("JigPull", ({ variables }) =>
    pullAnswer({
      closingIssuesReferences: list(
        [{ number: 12, repository: { databaseId: REPO_ID } }],
        `${String(variables.closing ?? "")}more`,
      ),
    }),
  );
  expect(await on.reads.refresher.refresh(PULL)).toMatchObject({
    kind: "unread",
    reason: "incomplete-read",
  });
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
});

test("a host cannot claim an offer while a cut closing list names its issue", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
  const { events } = await on.feed.poll(null, { takenOverPulls: true });
  const offered = events.at(-1);
  assert(offered?.kind === "work.offered");
  const { offerId, evidenceRevision, evaluationGeneration } = offered.payload;
  on.reads.answer("JigPull", () => pullAnswer(CUT_CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toMatchObject(CUT);
  const nowMs = on.scratch.clock.now();
  expect(
    await on.store().claimWork({
      ...on.host(),
      offerId,
      workId: ISSUE_WORK,
      expectedEvidenceRevision: evidenceRevision,
      evaluationGeneration,
      authorityGeneration: 1,
      id: "claim-cut-list",
      leaseId: "a".repeat(32),
      nowMs,
      expiresAtMs: nowMs + 600_000,
    }),
  ).toMatchObject({ ok: false, code: "stale-evidence" });
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
});

test("a person's retry waits while a cut closing list names its issue", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
  const lease = await on.claim(ISSUE_WORK);
  assert(typeof lease === "object", String(lease));
  expect(await on.end(lease, "failed")).toMatchObject({ ok: true });
  let refused: unknown;
  on.reads.answer("JigPull", () => pullAnswer(CUT_CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toMatchObject(CUT);
  await on.store().decideViewerWork("retry-cut-list", (rows) => {
    refused = rows.record({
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
    return { keep: refused === undefined, value: true };
  });
  expect(refused).toMatchObject({ code: "pull-open" });
});

test("a read that broke after a page of closing references is due again once its hold ends", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  let broken = true;
  on.reads.answer("JigPull", ({ variables }) =>
    variables.closing && broken
      ? { kind: "refused", code: "invalid-reply" }
      : pullAnswer(variables.closing ? {} : CUT_CLOSES),
  );
  const { refresher } = on.reads;
  const pending = () => refresher.refreshPending(PULL.partition, { limit: 5 });
  // No delivery named the pull request: only the broken read makes it due.
  expect(await refresher.refresh(PULL)).toMatchObject({ kind: "unread" });
  expect(await pending()).toEqual([]);
  on.scratch.advance(3_600_001);
  expect(await pending()).toMatchObject([
    { ...PULL, result: { kind: "unread", reason: "invalid-reply" } },
  ]);
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  on.scratch.advance(3_600_001);
  broken = false;
  expect(await pending()).toMatchObject([{ ...PULL, result: REFRESHED }]);
  on.scratch.advance(3_600_001);
  expect(await pending()).toEqual([]);
});

test("a source that leaves the Hub between two pages leaves nothing of the first", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  const { scope } = on.reads;
  on.reads.answer("JigPull", async ({ variables }) => {
    if (!variables.closing) return pullAnswer(CUT_CLOSES);
    spyOn(scope, "check").mockResolvedValue({ kind: "outside" });
    return pullAnswer();
  });
  expect(await on.reads.refresher.refresh(PULL)).toMatchObject({
    kind: "unread",
    reason: "outside-scope",
  });
  const { partition, target } = PULL;
  expect(on.store().sourceItem(partition, target)).toBeUndefined();
  expect(on.store().sourceLinks(partition, target)).toEqual([]);
});

test("a delivery that lands before a broken read is recorded is not held back by it", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  let reads = 0;
  on.reads.answer("JigPull", ({ variables }) => {
    if (variables.closing) return { kind: "refused", code: "invalid-reply" };
    reads += 1;
    return pullAnswer(reads === 1 ? CUT_CLOSES : {});
  });
  const store = on.store();
  const { partition, target } = PULL;
  const record = store.recordCoverageGap;
  spyOn(store, "recordCoverageGap").mockImplementationOnce(async (gap) => {
    await store.recordWebhookDelivery({
      ...PULL,
      authenticatedIdentity: "before-the-gap",
      bodyDigest: `sha256:${"d".repeat(64)}`,
      receivedAtMs: on.scratch.clock.now(),
    });
    return await record(gap);
  });
  // The read that the delivery overtook leaves neither a link nor a gap.
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(reads).toBe(2);
  expect(store.sourceLinks(partition, target)).toEqual([]);
  expect(store.openCoverageGaps(partition, 10)).toEqual([]);
});

test("a pull request that turns out not to exist gives up the links of its broken read", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  on.reads.answer("JigPull", () => pullAnswer(CUT_CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toMatchObject(CUT);
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  on.reads.answer("JigPull", () => absentPull);
  expect(await on.reads.refresher.refresh(PULL)).toEqual({ kind: "absent" });
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
});

test("an issue names the open pull request whose own closing list is unreadable", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  on.reads.answer("JigPull", () => pullAnswer(HIDDEN_CLOSES));
  on.reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({
      number: variables.number,
      ...(variables.number === 12 ? closedBy() : {}),
    }),
  );
  on.scratch.advance(1_000);
  expect(await on.reads.refresher.refresh(PULL)).toMatchObject(CUT);
  expect(on.store().sourceItem(PULL.partition, PULL.target)).toBeUndefined();
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  // Another issue of the repository is not named, and starts.
  expect(await on.dispatch({ repo: REPO, number: "13" })).toMatchObject({
    workId: `issue:${FORGE}:${REPO_ID}:13`,
  });
  // Once the pull request is closed, the issue no longer names it as open.
  on.reads.answer("JigIssue", () => issueAnswer(closedBy("CLOSED")));
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
});

test("a readable pull request decides over what the issue said before", async () => {
  await using on = await openTakeover();
  on.reads.answer("JigIssue", () => issueAnswer(closedBy()));
  await on.seedIssue();
  await expect(on.dispatch()).rejects.toEqual(refusal("pull-open"));
  on.reads.answer("JigPull", () => pullAnswer());
  expect(await on.reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
});

test("an issue whose own list of closing pull requests is not whole waits alone", async () => {
  await using on = await openTakeover();
  on.reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({
      number: variables.number,
      ...(variables.number === 12
        ? { closedByPullRequestsReferences: list([], "more") }
        : {}),
    }),
  );
  await expect(on.dispatch()).rejects.toEqual(refusal("source-unread"));
  expect(await on.dispatch({ repo: REPO, number: "13" })).toMatchObject({
    workId: `issue:${FORGE}:${REPO_ID}:13`,
  });
});

test("an offer waits for its issue to be read after a pull request that hides its closing list", async () => {
  await using on = await openTakeover();
  await on.seedIssue();
  expect(await on.dispatch()).toMatchObject({ workId: ISSUE_WORK });
  on.scratch.advance(1_000);
  on.reads.answer("JigPull", () => pullAnswer(HIDDEN_CLOSES));
  expect(await on.reads.refresher.refresh(PULL)).toMatchObject(CUT);
  expect(await on.claim(ISSUE_WORK)).toBe("not offered");
  // The issue is read again and names no open pull request.
  await on.seedIssue();
  expect(await on.claim(ISSUE_WORK)).toMatchObject({ attempt: 1 });
});
