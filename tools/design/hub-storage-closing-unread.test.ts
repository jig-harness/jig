// Scope: how the Hub keeps that it does not know every issue that a pull
// request closes, and which issues wait for it, on each engine that stores a
// Hub.
import { expect, test } from "bun:test";
import { drainSourceInvalidations } from "../../packages/hub/src/intake/drain.ts";
import {
  issueWork,
  pickupTerms,
} from "../../packages/hub/src/program/issue-offers.ts";
import {
  type RecoveredHubStorage,
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import type { ClosingPull } from "../../packages/hub/src/storage/source-model.ts";
import { submit } from "./hub-connector-fixture.ts";
import { grant, host, ownerEnrollment } from "./hub-storage-fixture.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const FORGE = "github.com";
const REPOSITORY = "1001";
const PULL = {
  partition: repoPartition(FORGE, REPOSITORY),
  target: '["pull",7]',
};
const issue = (number: number) => ({
  partition: trackerPartition(FORGE),
  target: JSON.stringify([REPOSITORY, String(number)]),
});
const workId = (number: number) => `issue:${FORGE}:${REPOSITORY}:${number}`;
const accepted = expect.objectContaining({ ok: true });

async function opened(
  f: ReturnType<typeof recoveryFixture>,
  now: () => number,
) {
  const hub = await open(f, { now });
  for (const partition of [PULL.partition, issue(1).partition])
    expect(await hub.addPartition(partition)).toEqual(accepted);
  return hub;
}

const heard = async (hub: RecoveredHubStorage, atMs: number) =>
  expect(
    await hub.recordWebhookDelivery({
      ...PULL,
      authenticatedIdentity: `delivery-${atMs}`,
      bodyDigest: `sha256:${"f".repeat(64)}`,
      receivedAtMs: atMs,
    }),
  ).toEqual(accepted);

type State = "open" | "closed" | "merged";
const seen = (state: State | undefined, observedAtMs: number) => ({
  sourceInstanceId: FORGE,
  repo: "sample/widgets",
  prNumber: 7,
  ...(state && { state }),
  observedAtMs,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  mergeableState: "clean" as const,
  unresolvedThreadCount: 0,
});

/** A read of the pull request that shows these issues, and maybe not all. */
const readPull = async (
  hub: RecoveredHubStorage,
  atMs: number,
  closes: readonly number[],
  isWhole: boolean,
  state: State | null = "open",
) =>
  expect(
    await hub.recordTrustedRead({
      captured: hub.captureSourceTarget(PULL),
      sourceUpdatedAtMs: 100,
      coverage: isWhole ? "complete" : "partial",
      reads: [
        {
          kind: "forge",
          repositoryId: REPOSITORY,
          observation: seen(state ?? undefined, atMs),
        },
      ],
      links: [
        {
          producer: FORGE,
          scope: REPOSITORY,
          factFamily: "closing-references",
          relation: "closes",
          peers: closes.map((number) => {
            const { partition, target } = issue(number);
            return { partition, item: target };
          }),
        },
      ],
      ...(isWhole ? {} : { closingUnread: true }),
    }),
  ).toEqual(accepted);

const failed = async (hub: RecoveredHubStorage, atMs: number) =>
  expect(
    await hub.recordCoverageGap({
      ...PULL,
      reason: "unreachable",
      observedAtMs: atMs,
      holdUntilAtMs: null,
    }),
  ).toEqual(accepted);

const readIssue = async (
  hub: RecoveredHubStorage,
  number: number,
  atMs: number,
  closedBy: readonly ClosingPull[] | null,
) =>
  expect(
    await hub.recordTrustedRead({
      captured: hub.captureSourceTarget(issue(number)),
      sourceUpdatedAtMs: 100,
      coverage: "complete",
      reads: [
        {
          kind: "tracker",
          verifiedRepositoryId: REPOSITORY,
          observation: {
            sourceInstanceId: FORGE,
            namespace: REPOSITORY,
            itemId: String(number),
            state: "open",
            title: "Sample issue",
            observedAtMs: atMs,
          },
        },
      ],
      closedBy,
    }),
  ).toEqual(accepted);

/** Why the pull request keeps the issue waiting, or nothing. */
const why = (hub: RecoveredHubStorage, number: number) =>
  hub
    .linkedPullsInTheWay(workId(number))
    .map(({ doubt }) => doubt ?? "closes it");

test("only the issues that an unread pull request may close wait for it", async () => {
  using f = recoveryFixture();
  using hub = await opened(f, () => 1_000);
  await readIssue(hub, 1, 200, []);
  // The first word of a pull request is enough, even if the Hub then stops.
  await heard(hub, 200);
  expect(why(hub, 1)).toEqual(["older-list"]);
  await readIssue(hub, 1, 201, []);
  await readIssue(hub, 2, 201, [[REPOSITORY, 7]]);
  await readIssue(hub, 3, 201, null);
  await readIssue(hub, 4, 201, [["2002", 7]]);
  expect([1, 2, 3, 4].map((number) => why(hub, number))).toEqual([
    [],
    ["named"],
    ["cut-list"],
    [],
  ]);
  // Only a newer list can help an older one, and only after a minute.
  await readIssue(hub, 5, 199, []);
  expect(hub.closersDue(workId(5), 60_199)).toBe(false);
  expect(hub.closersDue(workId(5), 60_200)).toBe(true);
  expect(hub.closersDue(workId(3), 60_200)).toBe(false);
  // What a cut list shows is certain, and a whole one ends every other wait.
  await readPull(hub, 300, [1], false);
  expect(why(hub, 1)).toEqual(["closes it"]);
  await readPull(hub, 301, [2], true);
  expect([1, 2, 3, 5].map((number) => why(hub, number))).toEqual([
    [],
    ["closes it"],
    [],
    [],
  ]);
});

test("a failed read raises a doubt only after news of the pull request", async () => {
  using f = recoveryFixture();
  using hub = await opened(f, () => 1_000);
  await readPull(hub, 200, [1], true);
  await failed(hub, 210);
  expect([why(hub, 1), why(hub, 2)]).toEqual([["closes it"], []]);
  await heard(hub, 220);
  await failed(hub, 230);
  expect([why(hub, 1), why(hub, 2)]).toEqual([["closes it"], ["older-list"]]);
  // An earlier whole list is not taken back by a cut one.
  await readPull(hub, 240, [], false);
  expect(why(hub, 1)).toEqual(["closes it"]);
});

test("a closed pull request with a cut list is in doubt again once something is heard of it", async () => {
  using f = recoveryFixture();
  using hub = await opened(f, () => 1_000);
  // Issue 2 stands only on a page that was not read.
  await readPull(hub, 200, [1], false, "closed");
  await readIssue(hub, 2, 210, []);
  expect(why(hub, 2)).toEqual([]);
  expect(hub.pendingSourceRefreshes(PULL.partition, 5, 9_000_000)).toEqual([]);
  await heard(hub, 220);
  expect(why(hub, 2)).toEqual(["older-list"]);
  // Perhaps only the later news is of its reopening.
  await readIssue(hub, 2, 221, []);
  expect(why(hub, 2)).toEqual([]);
  await heard(hub, 222);
  expect(why(hub, 2)).toEqual(["older-list"]);
  // Still closed: the wait ends. Open: it starts now, not when it was closed.
  await readPull(hub, 230, [1], false, "closed");
  expect(why(hub, 2)).toEqual([]);
  await readIssue(hub, 2, 240, []);
  await readPull(hub, 250, [1], false);
  expect(why(hub, 2)).toEqual(["older-list"]);
  await readPull(hub, 260, [1], false, "merged");
  await heard(hub, 270);
  expect(why(hub, 2)).toEqual([]);
});

test("a cut list is due again after a wait that doubles up to an hour", async () => {
  using f = recoveryFixture();
  let nowMs = 1_000;
  using hub = await opened(f, () => nowMs);
  const due = () => hub.pendingSourceRefreshes(PULL.partition, 5, nowMs);
  await readPull(hub, nowMs, [], false);
  for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
    nowMs += minutes * 60_000 - 1;
    expect(due()).toEqual([]);
    nowMs += 1;
    expect(due()).toEqual([{ ...PULL, holdUntilAtMs: nowMs }]);
    await readPull(hub, nowMs, [], false);
  }
  // News of the pull request makes it due at once, and starts the wait anew.
  await heard(hub, nowMs);
  expect(due()).toHaveLength(1);
  await readPull(hub, nowMs, [], false);
  expect(due()).toEqual([]);
  nowMs += 60_000;
  expect(due()).toHaveLength(1);
  await readPull(hub, nowMs, [], true);
  nowMs += 3_600_000;
  expect(due()).toEqual([]);
});

test("a connector's report counts from when the Hub kept it, not by the connector's clock", async () => {
  using f = recoveryFixture();
  let nowMs = 200;
  using hub = await opened(f, () => nowMs);
  const reported = async (sourceRevision: number, observedAtMs: number) =>
    expect(
      await submit(hub, [
        {
          kind: "forge",
          trust: "connector",
          coverage: "unknown",
          repositoryId: REPOSITORY,
          observation: { ...seen("open", observedAtMs), sourceRevision },
        },
      ]),
    ).toEqual(accepted);
  await readPull(hub, 200, [1], false, "closed");
  await readIssue(hub, 2, 210, []);
  // The connector's clock is behind both reads, and its count says nothing.
  nowMs = 220;
  await reported(1, 150);
  // A list whose read began before the report was kept does not settle it.
  await readIssue(hub, 2, 220, []);
  expect(why(hub, 2)).toEqual(["older-list"]);
  await readIssue(hub, 2, 221, []);
  // The same report again is no news.
  await reported(1, 150);
  expect(why(hub, 2)).toEqual([]);
});

test("a pull request that was gone is in doubt once something is heard of it", async () => {
  using f = recoveryFixture();
  using hub = await opened(f, () => 1_000);
  await readIssue(hub, 2, 200, []);
  const captured = hub.captureSourceTarget(PULL);
  await hub.recordTrustedAbsence({ captured, verifiedAtMs: 210 });
  expect(why(hub, 2)).toEqual([]);
  await heard(hub, 220);
  expect(why(hub, 2)).toEqual(["older-list"]);
});

/** A whole scan of the open pull requests misses it, and a read confirms it. */
async function scannedAway(hub: RecoveredHubStorage, nowMs: number) {
  const { partition, target: item } = PULL;
  const scan = { partition, scanBoundaryId: "scan", grantRevision: 1, nowMs };
  const page = { pageSeq: 1, totalPages: 1, complete: true, presentIds: [] };
  const scope = { kind: "pulls" } as const;
  expect(await hub.startInventoryScan({ ...scan, scope })).toEqual(accepted);
  expect(await hub.recordInventoryPage({ ...scan, ...page })).toEqual(accepted);
  const captured = hub.captureSourceTarget(PULL);
  const gone = { ...scan, item, captured, verifiedAtMs: nowMs };
  expect(await hub.confirmInventoryDeletion(gone)).toEqual(accepted);
}

const listed = (hub: RecoveredHubStorage, atMs: number) =>
  hub.recordListedPulls(PULL.partition, [PULL.target], atMs);

for (const wasRead of [false, true])
  for (const [way, news] of Object.entries({
    delivery: heard,
    listing: listed,
  }))
    test(`a pull request ${wasRead ? "read whole and then removed" : "never seen"} is in doubt after a ${way}`, async () => {
      using f = recoveryFixture();
      using hub = await opened(f, () => 1_000);
      if (wasRead) {
        await readPull(hub, 200, [1], true);
        await scannedAway(hub, 205);
      }
      await readIssue(hub, 2, 210, []);
      expect(why(hub, 2)).toEqual([]);
      await news(hub, 220);
      expect(why(hub, 2)).toEqual(["older-list"]);
    });

test("a listing that comes again after a stop is kept, and says nothing new", async () => {
  using f = recoveryFixture();
  using hub = await opened(f, () => 1_000);
  await readIssue(hub, 2, 210, []);
  expect(await listed(hub, 220)).toEqual({ ok: true, changed: true });
  // The sweep stopped before it read the pull request, and lists it again.
  for (const nowMs of [230, 240])
    expect(await listed(hub, nowMs)).toEqual({ ok: true, changed: false });
  expect(why(hub, 2)).toEqual(["older-list"]);
  // The wait counts from the first listing, so it is no longer than before.
  await readIssue(hub, 2, 225, []);
  expect(why(hub, 2)).toEqual([]);
});

for (const [doubt, own] of [
  ["named", [[REPOSITORY, 7]]],
  ["cut-list", null],
] as const)
  test(`an issue in doubt (${doubt}) is read again after a wait that doubles up to an hour`, async () => {
    using f = recoveryFixture();
    using hub = await opened(f, () => 1_000);
    await heard(hub, 0);
    let nowMs = 0;
    for (const minutes of [1, 1, 2, 4, 8, 16, 32, 60, 60]) {
      nowMs += minutes * 60_000;
      expect(hub.closersDue(workId(2), nowMs - 1)).toBe(false);
      expect(hub.closersDue(workId(2), nowMs)).toBe(true);
      await readIssue(hub, 2, nowMs, own);
      expect(why(hub, 2)).toEqual([doubt]);
    }
    // Time alone frees nothing; the issue's newer list does.
    await readIssue(hub, 2, nowMs + 1, []);
    expect(why(hub, 2)).toEqual([]);
    expect(hub.closersDue(workId(2), Number.MAX_SAFE_INTEGER)).toBe(false);
  });

test("a pull request that showed the issue and can't be read any more frees it by the issue's own newer list", async () => {
  using f = recoveryFixture();
  let nowMs = 10;
  using hub = await opened(f, () => nowMs);
  await readPull(hub, 10, [2], false);
  await readIssue(hub, 2, 11, []);
  // The last read succeeded: what it showed outweighs the issue's own list.
  expect(why(hub, 2)).toEqual(["closes it"]);
  expect(hub.closersDue(workId(2), Number.MAX_SAFE_INTEGER)).toBe(false);
  nowMs = 20;
  await heard(hub, 20);
  await failed(hub, 30);
  await readIssue(hub, 2, 20, []);
  expect(why(hub, 2)).toEqual(["closes it"]);
  // Still open and named, then with a list of the issue that is cut.
  for (const [minutes, own] of [
    [1, [[REPOSITORY, 7]]],
    [1, null],
    [2, null],
    [4, null],
  ] as const) {
    nowMs += minutes * 60_000;
    expect(hub.closersDue(workId(2), nowMs - 1)).toBe(false);
    expect(hub.closersDue(workId(2), nowMs)).toBe(true);
    await readIssue(hub, 2, nowMs, own);
    expect(why(hub, 2)).toEqual(["closes it"]);
  }
  await readIssue(hub, 2, ++nowMs, []);
  expect(why(hub, 2)).toEqual([]);
  expect(hub.closersDue(workId(2), Number.MAX_SAFE_INTEGER)).toBe(false);
  // Open again: a new doubt, which only a still newer list ends.
  await heard(hub, ++nowMs);
  expect(why(hub, 2)).toEqual(["closes it"]);
  await readIssue(hub, 2, ++nowMs, []);
  expect(why(hub, 2)).toEqual([]);
  // A later read that shows the issue outweighs that list, also once the next
  // one fails.
  await readPull(hub, ++nowMs, [2], false);
  expect(why(hub, 2)).toEqual(["closes it"]);
  await failed(hub, ++nowMs);
  expect(why(hub, 2)).toEqual(["closes it"]);
  await readIssue(hub, 2, ++nowMs, []);
  expect(why(hub, 2)).toEqual([]);
});

test("a closed pull request with a cut list that can't be read again frees the issue it showed the same way", async () => {
  using f = recoveryFixture();
  let nowMs = 10;
  using hub = await opened(f, () => nowMs);
  await readPull(hub, 10, [2], false, "closed");
  // The work side takes the read over in two writes.
  const read = hub.captureSourceTarget(PULL);
  expect(await hub.applySourceInvalidation(read)).toEqual(accepted);
  expect(await hub.confirmSourceInvalidation(read, 10)).toEqual(accepted);
  expect(why(hub, 2)).toEqual([]);
  // Nothing was heard of it, so no other issue waits.
  await failed(hub, 20);
  expect([why(hub, 2), why(hub, 3)]).toEqual([["closes it"], []]);
  expect(hub.closersDue(workId(2), 60_010)).toBe(true);
  await readIssue(hub, 2, 10, []);
  expect(why(hub, 2)).toEqual(["closes it"]);
  await readIssue(hub, 2, 30, []);
  expect(why(hub, 2)).toEqual([]);
  nowMs = 40;
  await heard(hub, 40);
  expect([why(hub, 2), why(hub, 3)]).toEqual([["closes it"], ["older-list"]]);
});

test("a cut list of a pull request in an unknown state keeps issues waiting", async () => {
  using f = recoveryFixture();
  using hub = await opened(f, () => 1_000);
  await readIssue(hub, 2, 190, []);
  await readPull(hub, 200, [1], false, null);
  expect(why(hub, 2)).toEqual(["older-list"]);
});

for (const isWhole of [false, true])
  test(`a closed pull request ${isWhole ? "" : "with a cut list "}that a listing shows open is news`, async () => {
    using f = recoveryFixture();
    using hub = await opened(f, () => 1_000);
    const isNews = async (nowMs: number, changed: boolean) =>
      expect(await listed(hub, nowMs)).toEqual({ ok: true, changed });
    await readPull(hub, 200, [1], isWhole, "closed");
    await readIssue(hub, 2, 210, []);
    await isNews(220, true);
    // What a whole list left out stays free; what it named may land again.
    expect(why(hub, 1)).toEqual(["closes it"]);
    expect(why(hub, 2)).toEqual(isWhole ? [] : ["older-list"]);
    expect(hub.pendingSourceRefreshes(PULL.partition, 5, 220)).toHaveLength(1);
    await readPull(hub, 240, [1], isWhole);
    await isNews(250, false);
    await readPull(hub, 260, [1], isWhole, "merged");
    await isNews(270, false);
  });

test("a link that a later read no longer showed is left to the issue's own newer list", async () => {
  using f = recoveryFixture();
  let nowMs = 10;
  using hub = await opened(f, () => nowMs);
  await readPull(hub, 10, [2, 3], false);
  // The text dropped issue 2, and the list stays cut.
  nowMs = 20;
  await heard(hub, 20);
  await readPull(hub, 30, [3], false);
  await readIssue(hub, 2, 20, []);
  await readIssue(hub, 3, 40, []);
  expect([why(hub, 2), why(hub, 3)]).toEqual([["closes it"], ["closes it"]]);
  expect(hub.closersDue(workId(2), 60_019)).toBe(false);
  expect(hub.closersDue(workId(2), 60_020)).toBe(true);
  expect(hub.closersDue(workId(3), Number.MAX_SAFE_INTEGER)).toBe(false);
  // A list that is cut, or that names the pull request, frees nothing.
  await readIssue(hub, 2, 50, null);
  expect(why(hub, 2)).toEqual(["closes it"]);
  await readIssue(hub, 2, 51, [[REPOSITORY, 7]]);
  expect(why(hub, 2)).toEqual(["closes it"]);
  await readIssue(hub, 2, 52, []);
  expect(why(hub, 2)).toEqual([]);
  // The next reads of the cut list don't bring the wait back.
  nowMs = 60_030;
  await readPull(hub, nowMs, [3], false);
  expect(why(hub, 2)).toEqual([]);
  // One that shows the issue again does, whatever its older list says.
  await readPull(hub, ++nowMs, [2, 3], false);
  expect(why(hub, 2)).toEqual(["closes it"]);
  await readPull(hub, ++nowMs, [3], false);
  expect(why(hub, 2)).toEqual(["closes it"]);
  await readIssue(hub, 2, ++nowMs, []);
  expect(why(hub, 2)).toEqual([]);
});

/** A person's offer of issue 2 past the unread pull request, and the Hub that
 * reopens on what the test left. */
async function dispatched(f: ReturnType<typeof recoveryFixture>) {
  let nowMs = 1_000;
  const repositories = [{ repositoryId: REPOSITORY, repoId: "sample/widgets" }];
  const configured = { ...f, config: { ...f.config, repositories } };
  const expiresAtMs = 9_000_000;
  ownerEnrollment(f.db, { ...grant, expiresAtMs }, "sample/widgets");
  const reopen = async () => {
    const fence = await f.anchor.readCoordinator("sample");
    if (!fence.ok) throw new Error(fence.code);
    return open(configured, { now: () => nowMs, expectedFence: fence.value });
  };
  const work = issueWork(FORGE, REPOSITORY, "2");
  const wire = {
    hostId: host.hostId,
    boot: host.boot,
    grantRevision: grant.revision,
  };
  const offer = async (hub: RecoveredHubStorage, offerId: string) => {
    const { watermark } = hub.captureSourceTarget(issue(2));
    const [enrolled] = hub.enrollments();
    if (!enrolled) throw new Error("no host");
    const terms = pickupTerms(work, enrolled, {
      offerId,
      watermark,
      repo: "sample/widgets",
      number: "2",
      baseBranch: "main",
      baseSha: "b".repeat(40),
    });
    expect(
      await hub.offerWork({ ...terms, lifetimeMs: 600_000, byPerson: true }),
    ).toEqual(accepted);
  };
  const claim = (hub: RecoveredHubStorage, offerId: string) => {
    const stored = f.db
      .query<{ evaluation: number }, [string]>(
        "SELECT evaluation FROM offer WHERE offer_id=?",
      )
      .get(offerId);
    return hub.claimWork({
      ...wire,
      id: `claim-${offerId}`,
      authorityGeneration: 1,
      offerId,
      workId: workId(2),
      expectedEvidenceRevision: hub.captureSourceTarget(issue(2)).watermark,
      evaluationGeneration: Number(stored?.evaluation),
      leaseId: "lease",
      expiresAtMs: nowMs + 60_000,
      nowMs,
    });
  };
  {
    using hub = await open(configured, { now: () => nowMs });
    for (const partition of [PULL.partition, issue(2).partition])
      expect(await hub.addPartition(partition)).toEqual(accepted);
    expect(
      await hub.recordDirectoryGrant({
        ...grant,
        subject: host.hostId,
        expiresAtMs,
      }),
    ).toEqual(accepted);
    expect(
      await hub.applyDirectoryGrant({
        subject: host.hostId,
        revision: grant.revision,
        destination: "work",
      }),
    ).toEqual(accepted);
    await readIssue(hub, 2, nowMs, null);
    await drainSourceInvalidations(hub, issue(2).partition, {
      nowMs: () => nowMs,
    });
    await heard(hub, nowMs);
    expect(why(hub, 2)).toEqual(["older-list"]);
    await offer(hub, "person");
  }
  return { reopen, offer, claim, wait: (ms: number) => (nowMs += ms) };
}

test("a person's offer past an unread pull request is still claimed after a restart", async () => {
  using f = recoveryFixture();
  const { reopen, claim } = await dispatched(f);
  using hub = await reopen();
  expect(await claim(hub, "person")).toEqual(accepted);
});

test("an offer that an older Hub made by itself does not go past what a person went past before", async () => {
  using f = recoveryFixture();
  const { reopen, offer, claim, wait } = await dispatched(f);
  const clock = "family='issue-offer-clock'";
  const row = f.db
    .query<{ body: string }, []>(`SELECT body FROM event_record WHERE ${clock}`)
    .get();
  // The person's offer ran out. An older Hub offers the issue, whatever the
  // unread list says, and renews only the row's offer ID and time.
  wait(700_000);
  {
    using hub = await reopen();
    await offer(hub, "older-hub");
  }
  f.db.run(`UPDATE event_record SET body=? WHERE ${clock}`, [row?.body ?? ""]);
  using hub = await reopen();
  expect(why(hub, 2)).toEqual(["older-list"]);
  expect(await claim(hub, "older-hub")).toEqual({
    ok: false,
    code: "stale-evidence",
  });
});
