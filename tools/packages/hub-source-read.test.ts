import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  createHarness,
  TRACKER,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import {
  encodeEntry,
  projectLogRecord,
} from "../../packages/hub/src/core/log-record.ts";
import { safeIdentifier } from "../../packages/hub/src/core/redact.ts";
import {
  SOURCE_LOG_EVENTS,
  sourceDefect,
} from "../../packages/hub/src/program/source-log.ts";
import { startRead } from "../../packages/hub/src/intake/read.ts";
import { pullTarget } from "../../packages/hub/src/intake/targets.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { CLOCK_MS, HubFixtureError } from "./hub-server-data.ts";
import {
  BASE,
  FORGE,
  HEAD,
  OWNER_ID,
  REPO_ID,
  REPO_PARTITION,
  repositorySubject,
} from "./hub-intake-fixture.ts";
import {
  absentPull,
  deliver,
  forbidden,
  forbiddenPull,
  hiddenRepository,
  list,
  openReads,
  outage,
  PULL,
  pullAnswer,
  pullData,
  pullRow,
  REFRESHED,
  refused,
  success,
  type Reads,
} from "./hub-read-fixture.ts";

const NEW_HEAD = "c".repeat(40);
const HOUR_MS = 3_600_000;
const QUOTA_WAIT_MS = 300_000;
const MINUTE_MS = 60_000;
const gaps = ({ storage }: Reads) =>
  storage.openCoverageGaps(REPO_PARTITION, 10);

test.each(["changes", "spans two pages"])(
  "a base check %s while threads are read",
  async (scenario) => {
    using reads = await openReads();
    const check = {
      __typename: "CheckRun",
      databaseId: 1,
      name: "gates",
      isRequired: true,
      status: "COMPLETED",
      conclusion: "FAILURE",
    };
    const rollup = (oid: string, nodes: readonly object[], next?: string) => ({
      target: { oid, statusCheckRollup: { contexts: list(nodes, next) } },
    });
    const headRef = rollup(HEAD, [check]);
    const paged = scenario === "spans two pages";
    const first = paged ? rollup(BASE, [], "base-next") : rollup(BASE, [check]);
    const last = rollup(BASE, [
      paged ? check : { ...check, conclusion: "SUCCESS" },
    ]);
    const core = {
      baseRef: { target: { oid: BASE, file: null } },
      mergeable: "MERGEABLE",
      headRef,
    };
    reads.answer("JigPullReadiness", ({ variables }) =>
      pullAnswer({
        ...core,
        baseChecksRef: variables.threads ? last : first,
        reviewThreads: {
          totalCount: 1,
          ...(variables.threads
            ? list([{ id: "resolved", isResolved: true }])
            : list([], "thread-next")),
        },
      }),
    );
    reads.answer("JigPullCheckReplay", () =>
      pullAnswer({
        ...core,
        checkPage0: headRef,
        checkPage1: first,
        checkPage2: last,
      }),
    );
    const [result] = await reads.github.readPulls(String(REPO_ID), [PULL]);
    expect(result).toMatchObject(
      paged
        ? {
            ok: true,
            value: {
              pullReadiness: {
                baseChecks: [{ name: "gates", status: "failed" }],
              },
            },
          }
        : {
            ok: false,
            failure: { code: "source-moved", retireReadiness: true },
          },
    );
    expect(reads.requests).toHaveLength(paged ? 3 : 2);
    if (paged)
      expect(reads.requests[1]?.variables).toMatchObject({
        baseChecks: "base-next",
        threads: "thread-next",
      });
  },
);

describe("a read that gives no facts", () => {
  /** A pull whose facts are known, then a delivery that makes them stale. */
  async function stalePull(options: Parameters<typeof openReads>[0] = {}) {
    const reads = await openReads(options);
    reads.answer("JigPull", () => pullAnswer());
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    deliver(reads.storage);
    return { reads, before: pullRow(reads), sent: reads.requests.length };
  }

  test("under an exhausted budget records a hold and a gap", async () => {
    const resetAtMs = CLOCK_MS + 45_000;
    const { reads, before, sent } = await stalePull({ capacity: 1, resetAtMs });
    using _ = reads;
    expect(await reads.refresher.refresh(PULL)).toEqual({
      kind: "unread",
      reason: "budget-exhausted",
      holdUntilAtMs: resetAtMs,
    });
    expect(reads.requests).toHaveLength(sent);
    expect(gaps(reads)).toMatchObject([
      { ...PULL, reason: "budget-exhausted", holdUntilAtMs: resetAtMs },
    ]);
    expect(pullRow(reads)).toEqual(before);
    // The worker waits for the hold, then one good read closes the gap.
    expect(
      await reads.refresher.refreshPending(REPO_PARTITION, { limit: 10 }),
    ).toEqual([]);
    await reads.clock.advance(45_000);
    expect(
      await reads.refresher.refreshPending(REPO_PARTITION, { limit: 10 }),
    ).toMatchObject([{ result: REFRESHED }]);
    expect(gaps(reads)).toEqual([]);
  });

  test("under an open breaker records a hold and a gap", async () => {
    const { reads, before } = await stalePull();
    using _ = reads;
    reads.answer("JigPull", () => outage);
    expect(await reads.refresher.refresh(PULL)).toMatchObject({
      kind: "unread",
      reason: "unreachable",
    });
    const sent = reads.requests.length;
    const held = await reads.refresher.refresh(PULL);
    expect(held).toMatchObject({ kind: "unread", reason: "breaker-open" });
    expect(reads.requests).toHaveLength(sent);
    const [gap] = gaps(reads);
    expect(gap).toMatchObject({ ...PULL, reason: "breaker-open" });
    expect(gap?.holdUntilAtMs).toBeGreaterThan(CLOCK_MS);
    expect(pullRow(reads)).toEqual(before);
    // Once the breaker recovers, the waiting target is read and the gap ends.
    reads.answer("JigPull", () => pullAnswer());
    await reads.recover();
    expect(
      await reads.refresher.refreshPending(REPO_PARTITION, { limit: 10 }),
    ).toMatchObject([{ result: REFRESHED }]);
    expect(gaps(reads)).toEqual([]);
  });

  test.each([
    ["access refused", refused("access-missing"), "access-missing"],
    ["a quota wait", refused("quota-wait"), "quota-wait"],
    ["a hidden repository", hiddenRepository, "not-visible"],
    ["a forbidden pull", forbiddenPull, "not-visible"],
    [
      "another repository under the same name",
      success({
        repository: {
          databaseId: REPO_ID + 1,
          nameWithOwner: "example-owner/sample",
          pullRequest: pullData(),
        },
      }),
      "not-visible",
    ],
    [
      "the same repository under another owner",
      success({
        repository: {
          databaseId: REPO_ID,
          nameWithOwner: "other-owner/sample",
          owner: { databaseId: OWNER_ID + 1 },
          pullRequest: pullData(),
        },
      }),
      "not-visible",
    ],
    [
      "an answer without a head",
      pullAnswer({ headRefOid: null }),
      "invalid-reply",
    ],
    [
      "an answer about another pull",
      pullAnswer({ number: 8 }),
      "invalid-reply",
    ],
    [
      "a thread list without its nodes",
      pullAnswer({ reviewThreads: { ...list([]), nodes: null } }),
      "incomplete-read",
    ],
    [
      "a timeline without its nodes",
      pullAnswer({ timelineItems: { ...list([]), nodes: null } }),
      "incomplete-read",
    ],
    [
      "a thread list without an end",
      pullAnswer({ reviewThreads: { nodes: [] } }),
      "incomplete-read",
    ],
  ] as const)("with %s keeps the known facts", async (_, reply, reason) => {
    const { reads, before } = await stalePull();
    using _reads = reads;
    reads.answer("JigPull", () => reply);
    // Nothing names a time, so a pull is asked for again after a minute.
    const waitMs = reason === "quota-wait" ? QUOTA_WAIT_MS : MINUTE_MS;
    expect(await reads.refresher.refresh(PULL)).toEqual({
      kind: "unread",
      reason,
      holdUntilAtMs: reads.clock.wallMs() + waitMs,
    });
    expect(gaps(reads)).toMatchObject([{ ...PULL, reason }]);
    expect(pullRow(reads)).toEqual(before);
  });

  test("reports the requested pull when the reply describes another", async () => {
    using reads = await openReads();
    reads.answer("JigPull", () =>
      pullAnswer({ number: 8, title: "private-reply" }),
    );
    expect(await reads.refresher.refresh(PULL)).toMatchObject({
      kind: "unread",
      reason: "invalid-reply",
    });
    expect(reads.defects).toEqual([
      { stage: "read", ...PULL, cause: "invalid-reply" },
    ]);
    const [defect] = reads.defects;
    if (!defect) throw new Error("Missing read diagnostic");
    expect(
      projectLogRecord(sourceDefect(defect), CLOCK_MS, SOURCE_LOG_EVENTS),
    ).toEqual({
      droppedFields: 0,
      entry: {
        atMs: CLOCK_MS,
        level: "error",
        event: "hub.source",
        fields: {
          stage: "read",
          family: "repository",
          fault: "invalid-reply",
          sourceId: FORGE,
          namespace: String(REPO_ID),
          targetKind: "pull",
          itemId: "7",
        },
      },
    });
  });

  test("preserves bounded references for long, opaque and secret-shaped stable IDs", () => {
    const digest = (value: string) =>
      `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;
    const longSource = `source-${"s".repeat(90)}`;
    const opaqueTeam = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const secretLikeItem = "ghp_0123456789abcdefghijklmnopqrstuvwxyz1234";
    const uuid = "123e4567-e89b-12d3-a456-426614174000";

    // The shared logger's identifier guard stays strict.
    expect(safeIdentifier(longSource)).toBeNull();
    expect(safeIdentifier(opaqueTeam)).toBeNull();
    expect(safeIdentifier(secretLikeItem)).toBeNull();
    expect(safeIdentifier(uuid)).toBe(uuid);

    const projected = projectLogRecord(
      sourceDefect({
        stage: "read",
        partition: `tracker:${longSource}`,
        target: { kind: "issues", namespace: opaqueTeam },
        cause: "incomplete-read",
      }),
      CLOCK_MS,
      SOURCE_LOG_EVENTS,
    );
    expect(projected).toEqual({
      droppedFields: 0,
      entry: {
        atMs: CLOCK_MS,
        level: "error",
        event: "hub.source",
        fields: {
          stage: "read",
          family: "tracker",
          fault: "incomplete-read",
          sourceId: digest(longSource),
          namespace: digest(opaqueTeam),
          targetKind: "issues",
        },
      },
    });
    const encodedListing = projected.entry ? encodeEntry(projected.entry) : "";
    expect(encodedListing).not.toContain(longSource);
    expect(encodedListing).not.toContain(opaqueTeam);

    const itemProjected = projectLogRecord(
      sourceDefect({
        stage: "read",
        partition: `tracker:${uuid}`,
        target: JSON.stringify([opaqueTeam, secretLikeItem]),
        cause: "invalid-reply",
      }),
      CLOCK_MS,
      SOURCE_LOG_EVENTS,
    );
    expect(itemProjected).toEqual({
      droppedFields: 0,
      entry: {
        atMs: CLOCK_MS,
        level: "error",
        event: "hub.source",
        fields: {
          stage: "read",
          family: "tracker",
          fault: "invalid-reply",
          sourceId: uuid,
          namespace: digest(opaqueTeam),
          targetKind: "issue",
          itemId: digest(secretLikeItem),
        },
      },
    });
    const encodedItem = itemProjected.entry
      ? encodeEntry(itemProjected.entry)
      : "";
    expect(encodedItem).not.toContain(secretLikeItem);
    expect(encodedItem).not.toContain(opaqueTeam);

    // Values outside the accepted 128-character stable ID domain remain omitted.
    const invalidProjected = projectLogRecord(
      sourceDefect({
        stage: "read",
        partition: `tracker:${"x".repeat(129)}`,
        target: { kind: "issues", namespace: "has space" },
        cause: "invalid-reply",
      }),
      CLOCK_MS,
      SOURCE_LOG_EVENTS,
    );
    expect(invalidProjected).toEqual({
      droppedFields: 0,
      entry: {
        atMs: CLOCK_MS,
        level: "error",
        event: "hub.source",
        fields: {
          stage: "read",
          family: "tracker",
          fault: "invalid-reply",
          targetKind: "issues",
        },
      },
    });
  });

  test("because its transport broke is a reported defect", async () => {
    const { reads, before } = await stalePull();
    using _ = reads;
    reads.answer("JigPull", () => {
      throw Object.assign(new HubFixtureError("sent with token-1234"), {
        code: "ECONNRESET",
      });
    });
    expect(await reads.refresher.refresh(PULL)).toMatchObject({
      kind: "unread",
      reason: "defect",
    });
    expect(gaps(reads)).toHaveLength(1);
    expect(pullRow(reads)).toEqual(before);
    // The supervisor learns what broke, and never the message.
    expect(reads.defects).toEqual([
      {
        stage: "read",
        partition: REPO_PARTITION,
        cause: "HubFixtureError ECONNRESET",
      },
    ]);
    expect(JSON.stringify(gaps(reads))).not.toContain("token-1234");
  });

  test("asks again when a delivery landed before it failed", async () => {
    const { reads, sent } = await stalePull();
    using _ = reads;
    reads.answer("JigPull", () => {
      const first = reads.requests.length === sent + 1;
      if (first) deliver(reads.storage);
      return first ? forbiddenPull : pullAnswer();
    });
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    expect(reads.requests).toHaveLength(sent + 2);
  });

  /** Let one delivery land between a failed read and its gap. */
  function deliverBeforeGap({ storage }: Reads) {
    const record = storage.recordCoverageGap;
    storage.recordCoverageGap = (gap) => {
      storage.recordCoverageGap = record;
      deliver(storage);
      return record(gap);
    };
  }

  test("asks again when a delivery landed just before its gap", async () => {
    const { reads, sent } = await stalePull();
    using _ = reads;
    reads.answer("JigPull", () =>
      reads.requests.length === sent + 1 ? forbiddenPull : pullAnswer(),
    );
    deliverBeforeGap(reads);
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    expect(gaps(reads)).toEqual([]);
  });

  test("holds back no delivery that landed just before its own defect", async () => {
    const { reads } = await stalePull();
    using _ = reads;
    const { storage } = reads;
    const commit = storage.recordTrustedRead;
    storage.recordTrustedRead = () => {
      storage.recordTrustedRead = commit;
      throw new TypeError("the commit broke");
    };
    deliverBeforeGap(reads);
    expect(await reads.refresher.refresh(PULL)).toEqual({
      kind: "unread",
      reason: "stale-evidence",
      holdUntilAtMs: null,
    });
    expect(gaps(reads)).toEqual([]);
    expect(
      await reads.refresher.refreshPending(REPO_PARTITION, { limit: 5 }),
    ).toMatchObject([{ result: REFRESHED }]);
  });

  test("leaves no gap of a moving source on a delivery that came after it", async () => {
    const { reads } = await stalePull();
    using _ = reads;
    reads.answer("JigPull", ({ variables }) =>
      variables.threads === null
        ? pullAnswer({ reviewThreads: list([{ isResolved: false }], "page-2") })
        : pullAnswer({ headRefOid: NEW_HEAD }),
    );
    deliverBeforeGap(reads);
    expect(await reads.refresher.refresh(PULL)).toEqual({
      kind: "unread",
      reason: "stale-evidence",
      holdUntilAtMs: null,
    });
    expect(gaps(reads)).toEqual([]);
  });

  test("ends at its deadline when the binding check never answers", async () => {
    const governed = createHarness();
    const read = startRead(
      {
        governed,
        key: TRACKER,
        scope: { check: () => Promise.withResolvers<never>().promise },
        requestId: () => "request-1",
        transport: () => Promise.reject(new HubFixtureError("nothing is sent")),
      },
      repositorySubject(REPO_ID),
      undefined,
    );
    const page = read.page({ operation: "Sample", query: "", variables: {} });
    await governed.clock.advance(10_000);
    expect(await page).toMatchObject({
      ok: false,
      failure: { code: "deadline-passed" },
    });
  });

  test("for a source nothing reads is out of scope", async () => {
    using reads = await openReads();
    expect(
      await reads.refresher.refresh({
        partition: repoPartition(FORGE, "1002"),
        target: pullTarget(7),
      }),
    ).toMatchObject({ kind: "unread", reason: "outside-scope" });
    expect(reads.requests).toEqual([]);
  });
});

describe("pages of one pull request", () => {
  const firstPage = { reviewThreads: list([{ isResolved: false }], "page-2") };

  /** Answer page one, then `second` whenever page two is asked for. */
  const twoPages = (reads: Reads, second: Record<string, unknown>) =>
    reads.answer("JigPull", ({ variables }) =>
      pullAnswer(variables.threads === null ? firstPage : second),
    );

  test("that agree become one set of facts", async () => {
    using reads = await openReads();
    twoPages(reads, {});
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    expect(reads.requests).toHaveLength(2);
    expect(pullRow(reads)?.unresolvedThreadCount).toBe(2);
  });

  test("that lead back to an earlier one are no whole read", async () => {
    using reads = await openReads();
    twoPages(reads, firstPage);
    expect(await reads.refresher.refresh(PULL)).toMatchObject({
      kind: "unread",
      reason: "incomplete-read",
    });
    expect(reads.requests).toHaveLength(2);
    expect(pullRow(reads)).toBe(undefined);
  });

  test("are a partial read when the source hid something on any of them", async () => {
    using reads = await openReads();
    const hidden = forbidden("repository", "pullRequest", "author");
    reads.answer("JigPull", ({ variables }) =>
      variables.threads === null ? pullAnswer(firstPage, hidden) : pullAnswer(),
    );
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    expect(pullRow(reads)?.families.state?.coverage).toBe("partial");
    expect(pullRow(reads)?.approval?.expiresAtMs ?? null).toBe(null);
  });

  test.each([
    ["head", { headRefOid: NEW_HEAD }],
    ["base", { baseRefOid: NEW_HEAD }],
    ["base branch", { baseRefName: "release" }],
    ["update time", { updatedAt: "2026-12-16T10:00:01Z" }],
  ])(
    "that disagree on the %s leave the facts as they were",
    async (_, second) => {
      using reads = await openReads();
      twoPages(reads, second);
      expect(await reads.refresher.refresh(PULL)).toEqual({
        kind: "unread",
        reason: "source-moved",
        holdUntilAtMs: null,
      });
      // Three whole reads, each stopped at its second page.
      expect(reads.requests).toHaveLength(6);
      expect(pullRow(reads)).toBe(undefined);
      expect(gaps(reads)).toMatchObject([{ reason: "source-moved" }]);
    },
  );

  test("are read again once the comparison rests", async () => {
    using reads = await openReads();
    let asked = 0;
    reads.answer("JigPull", ({ variables }) => {
      asked += 1;
      const head = asked === 1 ? HEAD : NEW_HEAD;
      return pullAnswer({
        ...(variables.threads === null ? firstPage : {}),
        headRefOid: head,
      });
    });
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    expect(asked).toBe(4);
    expect(pullRow(reads)?.headSha).toBe(NEW_HEAD);
  });

  test("stop when the source leaves this Hub between them", async () => {
    using reads = await openReads();
    reads.answer("JigPull", async () => {
      await reads.bindings.transfer(repositorySubject(REPO_ID), {
        fromInstanceId: "test-hub",
        toInstanceId: "other-hub",
        expectedGeneration: 1,
        unresolvedSends: 0,
        drained: true,
      });
      return pullAnswer(firstPage);
    });
    expect(await reads.refresher.refresh(PULL)).toMatchObject({
      kind: "unread",
      reason: "outside-scope",
    });
    expect(reads.requests).toHaveLength(1);
    expect(pullRow(reads)).toBe(undefined);
  });

  test("keep nothing when the source leaves this Hub during its only page", async () => {
    using reads = await openReads();
    reads.answer("JigPull", async () => {
      await reads.bindings.transfer(repositorySubject(REPO_ID), {
        fromInstanceId: "test-hub",
        toInstanceId: "other-hub",
        expectedGeneration: 1,
        unresolvedSends: 0,
        drained: true,
      });
      return pullAnswer();
    });
    expect(await reads.refresher.refresh(PULL)).toMatchObject({
      kind: "unread",
      reason: "outside-scope",
    });
    expect(pullRow(reads)).toBe(undefined);
  });

  test("stop when the binding cannot be verified between them", async () => {
    using reads = await openReads();
    reads.answer("JigPull", () => {
      reads.registry.failNextReads(50);
      return pullAnswer(firstPage);
    });
    expect(await reads.refresher.refresh(PULL)).toMatchObject({
      kind: "unread",
      reason: "scope-unverified",
    });
    expect(pullRow(reads)).toBe(undefined);
  });
});

test("a delivery that lands during a read forces another read", async () => {
  using reads = await openReads();
  let asked = 0;
  reads.answer("JigPull", () => {
    asked += 1;
    if (asked > 1) return pullAnswer({ headRefOid: NEW_HEAD });
    deliver(reads.storage);
    return pullAnswer();
  });
  expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(asked).toBe(2);
  expect(pullRow(reads)?.headSha).toBe(NEW_HEAD);
  expect(
    reads.storage.pendingSourceRefreshes(REPO_PARTITION, 10, CLOCK_MS),
  ).toEqual([]);
});

test("a source that never rests leaves a gap after three reads", async () => {
  using reads = await openReads();
  reads.answer("JigPull", () => {
    deliver(reads.storage);
    return pullAnswer();
  });
  expect(await reads.refresher.refresh(PULL)).toMatchObject({
    kind: "unread",
    reason: "stale-evidence",
  });
  expect(reads.requests).toHaveLength(3);
  expect(pullRow(reads)).toBe(undefined);
  expect(
    reads.storage.pendingSourceRefreshes(REPO_PARTITION, 10, CLOCK_MS),
  ).toMatchObject([PULL]);
});

describe("a pass over the waiting targets", () => {
  const pass = ({ refresher }: Reads, limit = 10) =>
    refresher.refreshPending(REPO_PARTITION, { limit });

  test("asks again about an unreadable pull after a change, or after a pause that doubles up to an hour", async () => {
    using reads = await openReads();
    reads.answer("JigPull", () => forbiddenPull);
    deliver(reads.storage);
    const unread = [{ result: { kind: "unread", reason: "not-visible" } }];
    expect(await pass(reads)).toMatchObject(unread);
    expect(await pass(reads)).toEqual([]);
    expect(reads.requests).toHaveLength(1);
    await reads.clock.advance(1_000);
    deliver(reads.storage);
    expect(await pass(reads)).toMatchObject(unread);
    for (const minutes of [2, 4, 8, 16, 32, 60, 60]) {
      await reads.clock.advance(minutes * MINUTE_MS - 1);
      expect(await pass(reads)).toEqual([]);
      await reads.clock.advance(1);
      expect(await pass(reads)).toMatchObject(unread);
    }
    expect(reads.requests).toHaveLength(9);

    // An answer ends the row of failures.
    reads.answer("JigPull", () => pullAnswer());
    await reads.clock.advance(HOUR_MS);
    expect(await pass(reads)).toMatchObject([{ result: REFRESHED }]);
    reads.answer("JigPull", () => forbiddenPull);
    deliver(reads.storage);
    expect(await pass(reads)).toMatchObject([
      { result: { holdUntilAtMs: reads.clock.wallMs() + MINUTE_MS } },
    ]);
  });

  const numbers = [7, 8, 9];
  const pullOf = (number: number) => ({
    partition: REPO_PARTITION,
    target: pullTarget(number),
  });
  /** Pulls read well, whose next read fails though no delivery came. */
  async function failedQuietly(reads: Reads, state = "OPEN") {
    reads.answer("JigPull", ({ variables }) =>
      pullAnswer({ number: Number(variables.number), state }),
    );
    for (const number of numbers)
      expect(await reads.refresher.refresh(pullOf(number))).toEqual(REFRESHED);
    reads.answer("JigPull", () => forbiddenPull);
    for (const number of numbers)
      expect(await reads.refresher.refresh(pullOf(number))).toMatchObject({
        reason: "not-visible",
        holdUntilAtMs: reads.clock.wallMs() + MINUTE_MS,
      });
  }

  test("asks again about an open pull that no delivery named, once its hold ends", async () => {
    using reads = await openReads();
    await failedQuietly(reads);
    await reads.clock.advance(MINUTE_MS - 1);
    expect(await pass(reads)).toEqual([]);
    await reads.clock.advance(1);
    expect(await pass(reads, 1)).toMatchObject([
      { target: pullTarget(7), result: { reason: "not-visible" } },
    ]);
    reads.answer("JigPull", ({ variables }) =>
      pullAnswer({ number: Number(variables.number) }),
    );
    // The failed one waits for its longer hold, behind the two that are due.
    expect(await pass(reads)).toMatchObject([
      { target: pullTarget(8), result: REFRESHED },
      { target: pullTarget(9), result: REFRESHED },
    ]);
    await reads.clock.advance(2 * MINUTE_MS);
    expect(await pass(reads)).toMatchObject([
      { target: pullTarget(7), result: REFRESHED },
    ]);
    expect(gaps(reads)).toEqual([]);
    expect(await pass(reads)).toEqual([]);
  });

  test("asks again about a pull that was never read", async () => {
    using reads = await openReads();
    reads.answer("JigPull", () => forbiddenPull);
    await reads.refresher.refresh(PULL);
    await reads.clock.advance(MINUTE_MS);
    reads.answer("JigPull", () => pullAnswer());
    expect(await pass(reads)).toMatchObject([{ ...PULL, result: REFRESHED }]);
  });

  test("leaves a closed pull whose read failed to the next change", async () => {
    using reads = await openReads();
    await failedQuietly(reads, "CLOSED");
    await reads.clock.advance(HOUR_MS);
    expect(await pass(reads)).toEqual([]);
  });

  test("stops at a spent quota among pulls that no delivery named", async () => {
    using reads = await openReads();
    await failedQuietly(reads);
    await reads.clock.advance(MINUTE_MS);
    reads.answer("JigPull", () => refused("quota-wait"));
    const sent = reads.requests.length;
    expect(await pass(reads)).toMatchObject([
      { target: pullTarget(7), result: { reason: "quota-wait" } },
    ]);
    expect(reads.requests).toHaveLength(sent + 1);
  });

  test("settles an absent item of which nothing is kept", async () => {
    using reads = await openReads();
    reads.answer("JigPull", () => absentPull);
    deliver(reads.storage);
    expect(await pass(reads)).toMatchObject([{ result: { kind: "absent" } }]);
    expect(gaps(reads)).toEqual([]);
    await reads.clock.advance(HOUR_MS);
    expect(await pass(reads)).toEqual([]);
    // The work partition knows as well.
    expect(reads.storage.nextSourceInvalidation(REPO_PARTITION)).toBe(
      undefined,
    );
  });

  test("leaves the removal of a kept row to a scan", async () => {
    using reads = await openReads();
    reads.answer("JigPull", () => pullAnswer());
    await reads.refresher.refresh(PULL);
    deliver(reads.storage);
    reads.answer("JigPull", () => absentPull);
    expect(await pass(reads)).toMatchObject([
      { result: { kind: "unread", reason: "not-visible" } },
    ]);
    expect(pullRow(reads)).toBeDefined();
  });

  const several = (reads: Reads, numbers: readonly number[]) => {
    for (const number of numbers)
      deliver(reads.storage, {
        partition: REPO_PARTITION,
        target: pullTarget(number),
      });
  };

  test("reaches the targets behind those that must wait", async () => {
    using reads = await openReads();
    reads.answer("JigPull", () => forbiddenPull);
    several(reads, [7, 8, 9]);
    for (const number of [7, 8, 9])
      expect(await pass(reads, 1)).toMatchObject([
        { target: pullTarget(number) },
      ]);
    expect(await pass(reads, 1)).toEqual([]);
  });

  test("stops at a spent budget", async () => {
    using reads = await openReads({
      capacity: 0,
      resetAtMs: CLOCK_MS + 45_000,
    });
    several(reads, [7, 8, 9]);
    expect(await pass(reads)).toMatchObject([
      { result: { kind: "unread", reason: "budget-exhausted" } },
    ]);
  });

  test("stops at a spent quota and waits before it asks again", async () => {
    using reads = await openReads();
    reads.answer("JigPull", () => refused("quota-wait"));
    several(reads, [7, 8, 9]);
    const spent = { kind: "unread", reason: "quota-wait" };
    expect(await pass(reads)).toMatchObject([{ result: spent }]);
    expect(reads.requests).toHaveLength(1);
    // A quota whose reset the source names ends then, but within the hour.
    const now = reads.clock.wallMs();
    for (const [resetAtMs, holdUntilAtMs] of [
      [now + 90_000, now + 90_000],
      [now + 24 * HOUR_MS, now + HOUR_MS],
    ] as const) {
      reads.answer("JigPull", () => ({
        kind: "refused",
        code: "quota-wait",
        resetAtMs,
      }));
      expect(await reads.refresher.refresh(PULL)).toEqual({
        ...spent,
        holdUntilAtMs,
      } as never);
    }
  });
});

test("two refreshes of one target share one read", async () => {
  using reads = await openReads();
  const gate = Promise.withResolvers<void>();
  reads.answer("JigPull", async () => {
    await gate.promise;
    return pullAnswer();
  });
  const both = [reads.refresher.refresh(PULL), reads.refresher.refresh(PULL)];
  gate.resolve();
  expect(await Promise.all(both)).toEqual([REFRESHED, REFRESHED]);
  expect(reads.requests).toHaveLength(1);
  expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
  expect(reads.requests).toHaveLength(2);
});

describe("an approval the forge confirmed", () => {
  const approved = { reviewDecision: "APPROVED", reviews: list([]) };
  const live = ({ storage }: Reads, nowMs: number) =>
    storage.liveApproval({
      partition: PULL.partition,
      item: PULL.target,
      headSha: HEAD,
      baseSha: BASE,
      baseRef: "main",
      requirementsDigest: null,
      nowMs,
    });

  test("expires ten minutes after its read and ends with a read that omits it", async () => {
    using reads = await openReads();
    reads.answer("JigPull", () => pullAnswer(approved));
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    const observedAtMs = pullRow(reads)?.approval?.observedAtMs ?? 0;
    expect(live(reads, observedAtMs + 599_999)).toMatchObject({
      ok: true,
      value: { decision: "approved", expiresAtMs: observedAtMs + 600_000 },
    });
    expect(live(reads, observedAtMs + 600_000)).toEqual({
      ok: false,
      code: "stale-evidence",
    });
    // Without a base ref the answer says nothing of the approval.
    reads.answer("JigPull", () =>
      pullAnswer({ ...approved, baseRefName: null }),
    );
    await reads.refresher.refresh(PULL);
    expect(pullRow(reads)?.approval).toMatchObject({ expiresAtMs: null });
    expect(live(reads, observedAtMs).ok).toBe(false);
  });
});
