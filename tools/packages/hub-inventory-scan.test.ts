import { describe, expect, test } from "bun:test";
import {
  issueTarget,
  pullTarget,
} from "../../packages/hub/src/intake/targets.ts";
import {
  type InventoryScope,
  inventoryTarget,
} from "../../packages/hub/src/storage/index.ts";
import { CLOCK_MS } from "./hub-server-data.ts";
import {
  FOREIGN_REPO_ID,
  ISSUE_PARTITION,
  LINEAR_PARTITION,
  REPO_ID,
  REPO_PARTITION,
  repositorySubject,
  TEAM,
} from "./hub-intake-fixture.ts";
import {
  absentIssue,
  absentPull,
  deliver,
  forbiddenPull,
  hiddenRepository,
  issueAnswer,
  issuesAnswer,
  linearAnswer,
  linearIssue,
  linearListAnswer,
  openReads,
  outage,
  pagelessPulls,
  pullAnswer,
  pullsAnswer,
  REFRESHED,
  type Reads,
  refused,
  unexplainedNull,
} from "./hub-read-fixture.ts";

const PULLS: InventoryScope = { kind: "pulls" };
const SCAN = { partition: REPO_PARTITION, scope: PULLS };
const TEAM_ISSUES: InventoryScope = { kind: "issues", namespace: TEAM };
const BOUNDARY_MS = 15 * 60_000;

/** The source answers every pull request directly, so each has a known row. */
async function withPulls(reads: Reads, numbers: readonly number[]) {
  reads.answer("JigPull", ({ variables }) =>
    pullAnswer({ number: variables.number }),
  );
  for (const number of numbers)
    expect(
      await reads.refresher.refresh({
        partition: REPO_PARTITION,
        target: pullTarget(number),
      }),
    ).toEqual(REFRESHED);
}

/** Every kept pull request with what the last whole scan said about it. */
const rows = ({ storage }: Reads) =>
  Object.fromEntries(
    storage
      .boundSourceItems(REPO_PARTITION, {
        repositoryIds: [String(REPO_ID)],
        limit: 100,
      })
      .items.map(({ prNumber, verification }) => [prNumber, verification]),
  );
const direct = ({ requests }: Reads) =>
  requests.flatMap(({ operation, variables }) =>
    operation === "JigPull" ? [variables.number] : [],
  );
const gap = ({ storage }: Reads, scope: InventoryScope, partition: string) =>
  storage
    .openCoverageGaps(partition, 50)
    .find(({ target }) => target === inventoryTarget(scope));

describe("a scan that does not see the whole scope", () => {
  test.each([
    ["an outage", outage, "unreachable"],
    ["a refused read", refused("access-missing"), "access-missing"],
    ["a hidden repository", hiddenRepository, "not-visible"],
    ["a spent quota", refused("quota-wait"), "quota-wait"],
    ["a page without its nodes", pagelessPulls, "incomplete-read"],
  ] as const)("on %s deletes and marks nothing", async (_, reply, reason) => {
    using reads = await openReads();
    await withPulls(reads, [1, 2, 3]);
    const known = direct(reads).length;
    reads.answer("JigPulls", ({ variables }) =>
      variables.cursor === null ? pullsAnswer([1], "page-2") : reply,
    );
    expect(await reads.scanner.scan(SCAN)).toEqual({
      kind: "interrupted",
      reason,
    });
    expect(rows(reads)).toEqual({ 1: "current", 2: "current", 3: "current" });
    // No row was even asked about.
    expect(direct(reads)).toHaveLength(known);
    expect(gap(reads, PULLS, REPO_PARTITION)).toMatchObject({ reason });
    // The next whole scan starts over and closes the gap.
    reads.answer("JigPulls", () => pullsAnswer([1, 2, 3]));
    if (reply === outage) await reads.recover();
    expect(await reads.scanner.scan(SCAN)).toMatchObject({
      kind: "completed",
      deleted: [],
      kept: [],
    });
    expect(gap(reads, PULLS, REPO_PARTITION)).toBe(undefined);
  });

  test("reports the requested scope when a page omits its items", async () => {
    using reads = await openReads();
    reads.answer("JigPulls", () => pagelessPulls);
    expect(await reads.scanner.scan(SCAN)).toEqual({
      kind: "interrupted",
      reason: "incomplete-read",
    });
    expect(reads.defects).toEqual([
      {
        stage: "read",
        partition: REPO_PARTITION,
        target: PULLS,
        cause: "incomplete-read",
      },
    ]);
  });

  test("because its boundary ran out deletes nothing", async () => {
    let nowMs = CLOCK_MS;
    using reads = await openReads({ nowMs: () => nowMs });
    await withPulls(reads, [1, 2]);
    reads.answer("JigPulls", ({ variables }) => {
      if (variables.cursor === null) return pullsAnswer([1], "page-2");
      nowMs += BOUNDARY_MS;
      return pullsAnswer([]);
    });
    expect(await reads.scanner.scan(SCAN)).toEqual({
      kind: "interrupted",
      reason: "deadline-passed",
    });
    expect(rows(reads)).toEqual({ 1: "current", 2: "current" });
  });

  test("because its source moved away deletes nothing", async () => {
    using reads = await openReads();
    await withPulls(reads, [1, 2]);
    reads.answer("JigPulls", async () => {
      await reads.bindings.transfer(repositorySubject(REPO_ID), {
        fromInstanceId: "test-hub",
        toInstanceId: "other-hub",
        expectedGeneration: 1,
        unresolvedSends: 0,
        drained: true,
      });
      return pullsAnswer([1], "page-2");
    });
    expect(await reads.scanner.scan(SCAN)).toEqual({
      kind: "interrupted",
      reason: "outside-scope",
    });
    expect(rows(reads)).toEqual({ 1: "current", 2: "current" });
  });

  test("of a tracker namespace without a record reads nothing", async () => {
    using reads = await openReads();
    // A registry's silence proves nothing about a tracker namespace.
    expect(
      await reads.scanner.scan({
        partition: LINEAR_PARTITION,
        scope: { kind: "issues", namespace: "team-2" },
      }),
    ).toEqual({ kind: "interrupted", reason: "scope-unverified" });
    expect(reads.requests).toEqual([]);
  });
});

describe("a whole scan", () => {
  test("deletes only the row a direct read confirms absent", async () => {
    using reads = await openReads();
    await withPulls(reads, [1, 2, 3, 4, 5, 6, 7, 8]);
    const direct = {
      2: absentPull,
      3: forbiddenPull,
      4: refused("access-missing"),
      5: hiddenRepository,
      6: pullAnswer({ number: 6 }),
      7: unexplainedNull,
      // Last: an outage holds the reads that would follow it.
      8: outage,
    };
    reads.answer(
      "JigPull",
      ({ variables }) => direct[variables.number as keyof typeof direct],
    );
    // A list that moved while it was read may name an item twice.
    reads.answer("JigPulls", ({ variables }) =>
      variables.cursor === null
        ? pullsAnswer([1, 1], "page-2")
        : pullsAnswer([1]),
    );
    expect(await reads.scanner.scan(SCAN)).toMatchObject({
      kind: "completed",
      pages: 2,
      deleted: [pullTarget(2)],
      kept: [3, 4, 5, 6, 7, 8].map(pullTarget),
    });
    expect(rows(reads)).toEqual({
      1: "current",
      3: "stale-unverified",
      4: "stale-unverified",
      5: "stale-unverified",
      // Found by its direct read, so it is current again.
      6: "current",
      7: "stale-unverified",
      8: "stale-unverified",
    });
    // What kept each unproven row is on record.
    expect(
      Object.fromEntries(
        reads.storage
          .openCoverageGaps(REPO_PARTITION, 50)
          .map(({ target, reason }) => [target, reason]),
      ),
    ).toEqual({
      [pullTarget(3)]: "not-visible",
      [pullTarget(4)]: "access-missing",
      [pullTarget(5)]: "not-visible",
      [pullTarget(7)]: "not-visible",
      [pullTarget(8)]: "unreachable",
    });
    // The removal reached the work partition.
    expect(reads.storage.nextSourceInvalidation(REPO_PARTITION)).toBe(
      undefined,
    );
  });

  test("asks about every missing row, past the first hundred", async () => {
    using reads = await openReads({ capacity: 500 });
    const all = Array.from({ length: 101 }, (_, index) => index + 1);
    await withPulls(reads, all);
    reads.answer("JigPulls", () => pullsAnswer([]));
    reads.answer("JigPull", () => absentPull);
    const result = await reads.scanner.scan(SCAN);
    expect(result).toMatchObject({ kind: "completed", kept: [] });
    expect(result.kind === "completed" && result.deleted).toHaveLength(101);
    expect(rows(reads)).toEqual({});
  });

  test("keeps a row whose delivery lands during the direct read", async () => {
    using reads = await openReads();
    await withPulls(reads, [1]);
    reads.answer("JigPulls", () => pullsAnswer([]));
    reads.answer("JigPull", () => {
      deliver(reads.storage, {
        partition: REPO_PARTITION,
        target: pullTarget(1),
      });
      return absentPull;
    });
    expect(await reads.scanner.scan(SCAN)).toMatchObject({
      deleted: [],
      kept: [pullTarget(1)],
    });
    expect(Object.keys(rows(reads))).toEqual(["1"]);
  });

  test("sends no direct read while the source is held", async () => {
    using reads = await openReads();
    await withPulls(reads, [1, 2, 3]);
    const known = direct(reads).length;
    reads.answer("JigPulls", () => pullsAnswer([]));
    reads.answer("JigPull", () => outage);
    expect(await reads.scanner.scan(SCAN)).toMatchObject({
      deleted: [],
      kept: [1, 2, 3].map(pullTarget),
    });
    expect(direct(reads)).toHaveLength(known + 1);
    expect(Object.keys(rows(reads))).toEqual(["1", "2", "3"]);
    // Each unread row says why, and until when.
    expect(reads.storage.openCoverageGaps(REPO_PARTITION, 50)).toMatchObject([
      { target: pullTarget(1), reason: "unreachable" },
      ...[2, 3].map((number) => ({
        target: pullTarget(number),
        reason: "breaker-open",
        holdUntilAtMs: expect.any(Number),
      })),
    ]);
  });

  test("says so when its boundary ends between two direct reads", async () => {
    let nowMs = CLOCK_MS;
    using reads = await openReads({ nowMs: () => nowMs });
    await withPulls(reads, [1, 2, 3]);
    const known = direct(reads).length;
    reads.answer("JigPulls", () => pullsAnswer([]));
    reads.answer("JigPull", ({ variables }) => {
      if (variables.number === 2) nowMs += BOUNDARY_MS;
      return absentPull;
    });
    expect(await reads.scanner.scan(SCAN)).toEqual({
      kind: "interrupted",
      reason: "deadline-passed",
      deleted: [pullTarget(1)],
    });
    expect(direct(reads)).toHaveLength(known + 2);
    expect(rows(reads)).toEqual({
      2: "stale-unverified",
      3: "stale-unverified",
    });
    expect(gap(reads, PULLS, REPO_PARTITION)).toMatchObject({
      reason: "deadline-passed",
    });
  });

  test.each(["recordTrustedRead", "recordCoverageGap"])(
    "says so when the storage refuses %s",
    async (operation) => {
      using reads = await openReads();
      await withPulls(reads, [1, 2]);
      const known = direct(reads).length;
      reads.answer("JigPulls", () => pullsAnswer([]));
      if (operation === "recordCoverageGap")
        reads.answer("JigPull", () => forbiddenPull);
      Object.assign(reads.storage, {
        [operation]: () => ({ ok: false, code: "busy" }),
      });
      expect(await reads.scanner.scan(SCAN)).toEqual({
        kind: "refused",
        code: "busy",
        deleted: [],
      });
      expect(direct(reads)).toHaveLength(known + 1);
    },
  );

  test("stops its direct reads at a spent quota", async () => {
    using reads = await openReads();
    await withPulls(reads, [1, 2, 3]);
    const known = direct(reads).length;
    reads.answer("JigPulls", () => pullsAnswer([]));
    reads.answer("JigPull", () => refused("quota-wait"));
    expect(await reads.scanner.scan(SCAN)).toEqual({
      kind: "interrupted",
      reason: "quota-wait",
      holdUntilAtMs: expect.any(Number),
      deleted: [],
    });
    expect(direct(reads)).toHaveLength(known + 1);
    expect(gap(reads, PULLS, REPO_PARTITION)).toMatchObject({
      reason: "quota-wait",
      holdUntilAtMs: expect.any(Number),
    });
  });

  test("reports what broke a page", async () => {
    using reads = await openReads();
    reads.answer("JigPulls", () => {
      throw new TypeError("sent with token-1234");
    });
    expect(await reads.scanner.scan(SCAN)).toEqual({
      kind: "interrupted",
      reason: "defect",
    });
    expect(reads.defects).toEqual([
      { stage: "read", partition: REPO_PARTITION, cause: "TypeError" },
    ]);
  });

  test("that is cancelled asks about no further row", async () => {
    using reads = await openReads();
    await withPulls(reads, [1, 2, 3]);
    const known = direct(reads).length;
    const stop = new AbortController();
    reads.answer("JigPulls", () => pullsAnswer([]));
    reads.answer("JigPull", () => {
      stop.abort();
      return absentPull;
    });
    expect(await reads.scanner.scan({ ...SCAN, signal: stop.signal })).toEqual({
      kind: "interrupted",
      reason: "cancelled",
      deleted: [],
    });
    expect(direct(reads)).toHaveLength(known + 1);
    // Beside the scan, only the row it was asking about has a reason.
    expect(
      reads.storage
        .openCoverageGaps(REPO_PARTITION, 50)
        .map(({ target, reason }) => [target, reason]),
    ).toEqual([
      [inventoryTarget(PULLS), "cancelled"],
      [pullTarget(1), "cancelled"],
    ]);
  });

  test("of a repository's issues leaves other repositories alone", async () => {
    using reads = await openReads();
    const known = (number: number, namespace = REPO_ID) => ({
      partition: ISSUE_PARTITION,
      target: issueTarget(String(namespace), String(number)),
    });
    reads.answer("JigIssue", ({ variables }) =>
      issueAnswer({ number: variables.number }),
    );
    for (const number of [12, 13])
      expect(await reads.refresher.refresh(known(number))).toEqual(REFRESHED);
    reads.answer("JigIssues", () => issuesAnswer([12]));
    reads.answer("JigIssue", () => absentIssue);
    const { scanner } = reads;
    const scan = (namespace: number) =>
      scanner.scan({
        partition: ISSUE_PARTITION,
        scope: { kind: "issues", namespace: String(namespace) },
      });
    expect(await scan(FOREIGN_REPO_ID)).toEqual({
      kind: "interrupted",
      reason: "outside-scope",
    });
    expect(await scan(REPO_ID)).toMatchObject({
      kind: "completed",
      deleted: [known(13).target],
      kept: [],
    });
    const { storage } = reads;
    expect(storage.sourceItem(ISSUE_PARTITION, known(12).target)).toBeDefined();
  });

  test("of a team removes a trashed issue and keeps a moved one", async () => {
    using reads = await openReads();
    const id = (name: string) => issueTarget(TEAM, name);
    const issue = (name: unknown) =>
      linearIssue({ id: name, identifier: String(name).toUpperCase() });
    reads.answer("JigLinearIssue", ({ variables }) =>
      linearAnswer(issue(variables.issue)),
    );
    for (const name of ["here", "moved", "trashed"])
      await reads.refresher.refresh({
        partition: LINEAR_PARTITION,
        target: id(name),
      });
    reads.answer("JigLinearIssues", () =>
      linearListAnswer([{ id: "here" }, { id: "trashed", trashed: true }]),
    );
    reads.answer("JigLinearIssue", ({ variables }) =>
      variables.issue === "trashed"
        ? linearAnswer({ ...issue("trashed"), trashed: true })
        : linearAnswer(null, { id: variables.issue, team: { id: "team-2" } }),
    );
    expect(
      await reads.scanner.scan({
        partition: LINEAR_PARTITION,
        scope: TEAM_ISSUES,
      }),
    ).toMatchObject({
      kind: "completed",
      deleted: [id("trashed")],
      kept: [id("moved")],
    });
    const verification = (name: string) =>
      reads.storage.sourceItem(LINEAR_PARTITION, id(name))?.verification;
    expect(["here", "moved", "trashed"].map(verification)).toEqual([
      "current",
      "stale-unverified",
      undefined,
    ]);
  });
});

describe("a connector's whole scan", () => {
  const enumerate = (reads: Reads, present: readonly number[]) => {
    const scan = {
      ...SCAN,
      scanBoundaryId: "connector-scan",
      grantRevision: 4,
    };
    const { storage } = reads;
    expect(
      storage.startInventoryScan({ ...scan, nowMs: CLOCK_MS }),
    ).toMatchObject({ ok: true });
    expect(
      storage.recordInventoryPage({
        ...scan,
        pageSeq: 1,
        totalPages: 1,
        complete: true,
        presentIds: present.map(String),
        nowMs: CLOCK_MS,
      }),
    ).toMatchObject({ ok: true });
    return { ...scan, pages: 1 };
  };

  test("loses only the rows the Hub's own read finds absent", async () => {
    using reads = await openReads();
    await withPulls(reads, [1, 2, 3]);
    const known = direct(reads).length;
    const scan = enumerate(reads, [1]);
    expect(rows(reads)).toEqual({
      1: "current",
      2: "stale-unverified",
      3: "stale-unverified",
    });
    reads.answer("JigPull", ({ variables }) =>
      variables.number === 2
        ? absentPull
        : pullAnswer({ number: variables.number }),
    );
    await reads.scanner.confirmMissing(scan);
    expect(rows(reads)).toEqual({ 1: "current", 3: "current" });
    expect(direct(reads).slice(known)).toEqual([2, 3]);
  });

  test("of a source this Hub cannot read loses nothing", async () => {
    using reads = await openReads();
    await withPulls(reads, [1, 2]);
    const known = direct(reads).length;
    const scan = enumerate(reads, [1]);
    await reads.bindings.transfer(repositorySubject(REPO_ID), {
      fromInstanceId: "test-hub",
      toInstanceId: "other-hub",
      expectedGeneration: 1,
      unresolvedSends: 0,
      drained: true,
    });
    await reads.scanner.confirmMissing(scan);
    expect(rows(reads)).toEqual({ 1: "current", 2: "stale-unverified" });
    expect(direct(reads)).toHaveLength(known);
  });
});
