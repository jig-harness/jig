// Scope: the listing of a repository's open issues over real storage and the
// governed reader: which issues it leads to a read of, and where it stops.
import { expect, test } from "bun:test";
import { createIssueLister } from "../../packages/hub/src/intake/index.ts";
import { issueTarget } from "../../packages/hub/src/intake/targets.ts";
import { FORGE, ISSUE_PARTITION, REPO_ID } from "./hub-intake-fixture.ts";
import {
  absentIssue,
  hiddenRepository,
  issueAnswer,
  list as connection,
  openIssuesAnswer,
  openReads,
  outage,
  type Reads,
  refused,
} from "./hub-read-fixture.ts";
import { CLOCK_MS } from "./hub-server-data.ts";

const NAMESPACE = String(REPO_ID);
const EARLY = "2026-12-16T10:00:00Z";
const LATE = "2026-12-16T11:00:00Z";
const target = (number: number) => issueTarget(NAMESPACE, String(number));

/** A repository whose issues a test changes, as both queries answer them. */
async function openListing(
  issues: Record<string, string>,
  maxPages = 10,
  budget: Parameters<typeof openReads>[0] = { capacity: 1_000 },
) {
  const reads = await openReads(budget);
  const labels: Record<string, readonly string[]> = {};
  const relationships: Record<string, object> = {};
  const listedRelationships: Record<string, object> = {};
  const state = {
    issues,
    labels,
    relationships,
    listedRelationships,
    closed: new Set<string>(),
  };
  reads.answer("JigOpenIssues", ({ query }) =>
    openIssuesAnswer(
      state.issues,
      undefined,
      state.labels,
      undefined,
      query.includes("parent {") && query.includes("blockedBy(")
        ? { ...state.relationships, ...state.listedRelationships }
        : {},
    ),
  );
  reads.answer("JigIssue", ({ variables }) => {
    const number = String(variables.number);
    return issueAnswer({
      number: variables.number,
      updatedAt: state.issues[number] ?? LATE,
      state: state.closed.has(number) ? "CLOSED" : "OPEN",
      labels: labelled(state.labels[number] ?? []),
      ...state.relationships[number],
    });
  });
  const nowMs = () => reads.clock.wallMs();
  const lister = createIssueLister({
    forgeId: FORGE,
    storage: reads.storage,
    reader: reads.github,
    refresher: reads.refresher,
    nowMs,
    maxPages,
    onDefect: (defect) => reads.defects.push(defect),
  });
  return {
    reads,
    state,
    /** List once and answer the issues that were read. */
    async list(signal = new AbortController().signal) {
      const before = reads.requests.length;
      const result = await lister.list(NAMESPACE, signal);
      const asked = reads.requests.slice(before);
      return {
        ...result,
        pages: asked.filter(({ operation }) => operation === "JigOpenIssues")
          .length,
        issues: asked.flatMap(({ operation, variables }) =>
          operation === "JigIssue" ? [variables.number] : [],
        ),
      };
    },
    [Symbol.dispose]: () => reads[Symbol.dispose](),
  };
}

const labelled = (names: readonly string[]) =>
  connection(names.map((name) => ({ name })));

const stateOf = ({ storage }: Reads, number: number) =>
  storage.sourceItem(ISSUE_PARTITION, target(number))?.state;

test("an issue no delivery named is read once, and again only after a change", async () => {
  using listing = await openListing({ 12: EARLY, 13: EARLY });
  const { reads, state, list } = listing;
  expect((await list()).issues).toEqual([12, 13]);
  expect(stateOf(reads, 12)).toBe("open");
  expect(await list()).toMatchObject({ read: 0, pages: 1 });

  state.issues = { 13: LATE, 12: EARLY };
  expect((await list()).issues).toEqual([13]);
  // The work partition knows each read, so the issue can be offered.
  const watermark = reads.storage.captureSourceTarget({
    partition: ISSUE_PARTITION,
    target: target(13),
  }).watermark;
  expect(watermark).toBe(2);
  expect(reads.storage.nextSourceInvalidation(ISSUE_PARTITION)).toBe(undefined);
});

test("the GitHub poll finds parent and blocker edits at the same update time", async () => {
  using listing = await openListing({ 12: EARLY, 13: EARLY });
  const { reads, state, list } = listing;
  const issue = () => reads.storage.sourceItem(ISSUE_PARTITION, target(12));
  const blockers = () =>
    reads.storage
      .sourceLinks(ISSUE_PARTITION, target(12))
      .map(({ peer }) => peer.item);
  const parent = { number: 9, repository: { databaseId: 31 } };
  const blocker = { number: 14, repository: { databaseId: REPO_ID } };
  state.relationships[12] = { parent: null, blockedBy: connection([]) };
  await list();

  state.relationships[12] = { parent, blockedBy: connection([blocker]) };
  expect((await list()).issues).toEqual([12]);
  expect(issue()?.parentIssueRef).toMatchObject({
    namespace: "31",
    issueId: "9",
  });
  expect(blockers()).toEqual([target(14)]);
  expect((await list()).issues).toEqual([]);

  state.relationships[12] = { parent: null, blockedBy: connection([blocker]) };
  expect((await list()).issues).toEqual([12]);
  expect(issue()?.parentIssueRef).toBeUndefined();
  expect(blockers()).toEqual([target(14)]);

  state.relationships[12] = {
    parent: null,
    blockedBy: connection([{ ...blocker, number: 15 }]),
  };
  expect((await list()).issues).toEqual([12]);
  expect(blockers()).toEqual([target(15)]);

  state.relationships[12] = { parent: null, blockedBy: connection([]) };
  expect((await list()).issues).toEqual([12]);
  expect(blockers()).toEqual([]);
});

test("a truncated GitHub blocker set asks for a full read and never clears edges itself", async () => {
  using listing = await openListing({ 12: EARLY });
  const { reads, state, list } = listing;
  const blockers = () =>
    reads.storage
      .sourceLinks(ISSUE_PARTITION, target(12))
      .map(({ peer }) => peer.item);
  const blocker = { number: 14, repository: { databaseId: REPO_ID } };
  const nextBlocker = { ...blocker, number: 15 };
  state.relationships[12] = { blockedBy: connection([blocker]) };
  await list();

  state.listedRelationships[12] = { blockedBy: connection([], "blockers-2") };
  reads.answer("JigIssue", () => refused("invalid-reply"));
  expect((await list()).issues).toEqual([]);
  await reads.clock.advance(3_600_000);
  expect((await list()).issues).toEqual([12]);
  expect(blockers()).toEqual([target(14)]);

  await reads.clock.advance(3_600_000);
  reads.answer("JigIssue", () =>
    issueAnswer({ blockedBy: connection([nextBlocker]) }),
  );
  expect((await list()).issues).toEqual([12]);
  expect(blockers()).toEqual([target(15)]);
  await reads.clock.advance(300_000);
  expect((await list()).issues).toEqual([]);
});

test("an unreadable GitHub parent leaves its known value and the other issues visible", async () => {
  using listing = await openListing({ 12: EARLY, 13: EARLY });
  const { reads, state, list } = listing;
  const parentOf = () =>
    reads.storage.sourceItem(ISSUE_PARTITION, target(12))?.parentId;
  state.relationships[12] = {
    parent: { number: 9, repository: { databaseId: REPO_ID } },
  };
  await list();
  expect(parentOf()).toBe("9");

  state.issues[13] = LATE;
  reads.answer("JigOpenIssues", () => {
    const reply = openIssuesAnswer(state.issues, undefined, {}, undefined, {
      12: { parent: null },
    });
    if (reply.kind !== "success") return reply;
    return {
      ...reply,
      value: {
        ...reply.value,
        errors: [{ path: ["repository", "issues", "nodes", 0, "parent"] }],
      },
    };
  });
  expect(await list()).toMatchObject({ issues: [13], read: 1 });
  expect(parentOf()).toBe("9");
});

test("an issue that is no longer listed is read, if the listing is whole", async () => {
  using listing = await openListing({ 12: EARLY, 13: EARLY });
  const { reads, state, list } = listing;
  await list();
  state.issues = { 13: EARLY };
  state.closed.add("12");
  for (const [answer, why] of [
    [outage, "the next page failed"],
    [refused("invalid-reply"), "the next page was refused"],
    [hiddenRepository, "the repository is hidden"],
  ] as const) {
    reads.answer("JigOpenIssues", ({ variables }) =>
      variables.cursor === null
        ? openIssuesAnswer({ 13: EARLY }, "page-2")
        : answer,
    );
    expect((await list()).issues, why).toEqual([]);
    if (answer === outage) await reads.recover();
  }
  expect(stateOf(reads, 12)).toBe("open");
  reads.answer("JigOpenIssues", ({ variables }) =>
    variables.cursor === null
      ? openIssuesAnswer({ 13: EARLY }, "page-2")
      : openIssuesAnswer({}),
  );
  expect(await list()).toMatchObject({ pages: 2, issues: [12] });
  expect(stateOf(reads, 12)).toBe("closed");
  expect((await list()).issues).toEqual([]);
});

test("reports the requested repository when a listing reply is invalid", async () => {
  using listing = await openListing({});
  listing.reads.answer("JigOpenIssues", () => refused("invalid-reply"));
  expect(await listing.list()).toMatchObject({ short: true });
  expect(listing.reads.defects).toEqual([
    {
      stage: "read",
      partition: ISSUE_PARTITION,
      target: { kind: "issues", namespace: NAMESPACE },
      cause: "invalid-reply",
    },
  ]);
});

test("a listing finds a reopened issue even at the last read's timestamp", async () => {
  using listing = await openListing({ 12: EARLY });
  const { reads, state, list } = listing;
  await list();
  state.issues = {};
  state.closed.add("12");
  await list();
  expect(stateOf(reads, 12)).toBe("closed");

  state.issues = { 12: LATE };
  state.closed.delete("12");
  expect((await list()).issues).toEqual([12]);
  expect(stateOf(reads, 12)).toBe("open");
});

test("a listing stays within its pages and reads, and goes on where it stopped", async () => {
  const numbers = Array.from({ length: 130 }, (_, at) => at + 1);
  using listing = await openListing(
    Object.fromEntries(numbers.map((number) => [number, EARLY])),
  );
  const { reads, state, list } = listing;
  expect((await list()).issues).toEqual(numbers.slice(0, 100));
  expect((await list()).issues).toEqual(numbers.slice(100));
  // A source that never ends its pages is not asked for ever, and what it left
  // out is not taken for closed.
  reads.answer("JigOpenIssues", () => openIssuesAnswer({ 1: EARLY }, "more"));
  expect(await list()).toMatchObject({ pages: 10, issues: [] });
  expect(Object.keys(state.issues)).toHaveLength(130);
});

test("an issue that something else read during the pass is left alone", async () => {
  using listing = await openListing({ 12: EARLY, 13: EARLY });
  const { reads, list } = listing;
  reads.answer("JigIssue", async ({ variables }) => {
    if (variables.number === 12) {
      reads.answer("JigIssue", () => issueAnswer({ number: 13 }));
      await reads.refresher.refresh({
        partition: ISSUE_PARTITION,
        target: target(13),
      });
    }
    return issueAnswer({ number: variables.number });
  });
  expect(await list()).toMatchObject({ read: 1, issues: [12, 13] });
});

test("a read that something else overtakes keeps none of its answer", async () => {
  using listing = await openListing({ 12: EARLY });
  const { reads, list } = listing;
  const twelve = { partition: ISSUE_PARTITION, target: target(12) };
  reads.answer("JigIssue", async () => {
    reads.answer("JigIssue", () => issueAnswer({ title: "Newer" }));
    await reads.refresher.refresh(twelve);
    return issueAnswer({ title: "Older" });
  });
  expect(await list()).toMatchObject({ read: 0, issues: [12, 12] });
  expect(reads.storage.sourceItem(ISSUE_PARTITION, target(12))?.title).toBe(
    "Newer",
  );
  expect(reads.storage.captureSourceTarget(twelve).watermark).toBe(1);
});

test("a label that changed within the second of the last read is found", async () => {
  using listing = await openListing({ 12: EARLY, 13: EARLY });
  const { reads, state, list } = listing;
  await list();
  state.labels[12] = ["jig:hold"];
  expect((await list()).issues).toEqual([12]);
  expect((await list()).issues).toEqual([]);
  // Nothing may rest on an issue with more labels than one answer holds, so it
  // is read once to say so.
  const more = { ...labelled(["more"]), pageInfo: { hasNextPage: true } };
  reads.answer("JigOpenIssues", () =>
    openIssuesAnswer({ 12: EARLY, 13: EARLY }, undefined, {}, more),
  );
  reads.answer("JigIssue", ({ variables }) =>
    issueAnswer({ number: variables.number, updatedAt: EARLY, labels: more }),
  );
  expect((await list()).issues).toEqual([12, 13]);
  expect((await list()).issues).toEqual([]);
  expect(
    reads.storage.sourceItem(ISSUE_PARTITION, target(12))?.families.issueLabels
      ?.coverage,
  ).toBe("unknown");
});

test("a listing says nothing about an issue that was read while it was made", async () => {
  using listing = await openListing({ 12: EARLY });
  const { reads, state, list } = listing;
  await list();
  const before = openIssuesAnswer(state.issues);
  reads.answer("JigOpenIssues", async () => {
    // An issue changes and another one opens once the source has answered.
    state.labels[12] = ["ready"];
    for (const number of [12, 14])
      await reads.refresher.refresh({
        partition: ISSUE_PARTITION,
        target: target(number),
      });
    return before;
  });
  expect(await list()).toMatchObject({ read: 0, issues: [12, 14] });
  expect(stateOf(reads, 14)).toBe("open");
});

test("a spent quota ends the pass, and a held issue waits", async () => {
  using listing = await openListing({ 12: EARLY, 13: EARLY });
  const { reads, list } = listing;
  reads.answer("JigIssue", () => refused("quota-wait"));
  const spent = await list();
  expect(spent.issues).toEqual([12]);
  expect(spent.holdUntilAtMs).toBeGreaterThan(reads.clock.wallMs());
  // The hold of 12 lasts, so only 13 is asked for.
  reads.answer("JigIssue", () => absentIssue);
  expect((await list()).issues).toEqual([13]);

  const stop = new AbortController();
  stop.abort();
  expect((await list(stop.signal)).issues).toEqual([]);
  expect(reads.defects).toEqual([]);
});

test("a capped listing resumes from its next page without treating skipped pages as closed", async () => {
  using listing = await openListing({ 12: EARLY, 13: EARLY }, 1);
  const { reads, list } = listing;
  await reads.refresher.refresh({
    partition: ISSUE_PARTITION,
    target: target(12),
  });
  reads.answer("JigOpenIssues", ({ variables }) =>
    variables.cursor === null
      ? openIssuesAnswer({ 12: EARLY }, "page-2")
      : openIssuesAnswer({ 13: EARLY }),
  );
  expect(await list()).toMatchObject({ pages: 1, issues: [] });
  expect(await list()).toMatchObject({ pages: 1, issues: [13] });
  expect(stateOf(reads, 12)).toBe("open");
});

test("a complete multi-pass listing reads an issue missing from every page", async () => {
  using listing = await openListing({ 12: EARLY, 13: EARLY, 14: EARLY }, 1);
  const { reads, state, list } = listing;
  for (const number of [12, 13, 14])
    await reads.refresher.refresh({
      partition: ISSUE_PARTITION,
      target: target(number),
    });
  delete state.issues[14];
  state.closed.add("14");
  reads.answer("JigOpenIssues", ({ variables }) =>
    variables.cursor === null
      ? openIssuesAnswer({ 12: EARLY }, "page-2")
      : openIssuesAnswer({ 13: EARLY }),
  );
  expect((await list()).issues).toEqual([]);
  expect((await list()).issues).toEqual([14]);
  expect(stateOf(reads, 14)).toBe("closed");
});

test("issues due beyond a pass's read cap are serviced before another segment", async () => {
  const beginning = Object.fromEntries(
    Array.from({ length: 102 }, (_, index) => [index + 1, EARLY]),
  );
  using listing = await openListing({ ...beginning, 103: EARLY }, 1);
  const { reads, list } = listing;
  reads.answer("JigOpenIssues", ({ variables }) =>
    variables.cursor === null
      ? openIssuesAnswer(beginning, "page-2")
      : openIssuesAnswer({ 103: EARLY }),
  );
  expect((await list()).issues).toHaveLength(100);
  expect((await list()).issues).toEqual([101, 102]);
  expect((await list()).issues).toEqual([103]);
});

test("a quota hold preserves the failed page and earlier inventory", async () => {
  using listing = await openListing({ 12: EARLY, 13: EARLY, 14: EARLY }, 2, {
    capacity: 3,
    resetAtMs: CLOCK_MS + 60_000,
  });
  const { reads, state, list } = listing;
  for (const number of [12, 14])
    await reads.refresher.refresh({
      partition: ISSUE_PARTITION,
      target: target(number),
    });
  delete state.issues[14];
  state.closed.add("14");
  reads.answer("JigOpenIssues", ({ variables }) =>
    variables.cursor === null
      ? openIssuesAnswer({ 12: EARLY }, "page-2")
      : openIssuesAnswer({ 13: EARLY }),
  );
  const held = await list();
  expect(held).toMatchObject({ pages: 1, issues: [] });
  expect(held.holdUntilAtMs).toBeGreaterThan(reads.clock.wallMs());
  await reads.clock.advance(60_000);
  expect(await list()).toMatchObject({ pages: 1, issues: [13, 14] });
  expect(stateOf(reads, 12)).toBe("open");
  expect(stateOf(reads, 14)).toBe("closed");
});
