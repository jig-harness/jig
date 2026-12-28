// Scope: growing waits for pull requests whose reading ends as `unreachable`,
// recovery after a general outage once another request to the same source is
// answered (including across a Hub restart and for 200 waiting pull requests),
// immediate wake on a new delivery, and never counting an unanswered request.
import { describe, expect, test } from "bun:test";
import {
  createSourceRefresher,
  type SourceReader,
} from "../../packages/hub/src/intake/index.ts";
import { unread } from "../../packages/hub/src/intake/read.ts";
import {
  issueTarget,
  pullTarget,
} from "../../packages/hub/src/intake/targets.ts";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
import {
  FORGE,
  HEAD,
  ISSUE_PARTITION,
  openIntakeStorage,
  OWNER_ID,
  REPO_ID,
  REPO_PARTITION,
} from "./hub-intake-fixture.ts";
import {
  deliver,
  forbiddenPull,
  issueAnswer,
  list,
  openReads,
  PULL,
  pullAnswer,
  pullRow,
  REFRESHED,
  type Reads,
} from "./hub-read-fixture.ts";

const NEW_HEAD = "c".repeat(40);
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

const pass = ({ refresher }: Reads, limit = 10) =>
  refresher.refreshPending(REPO_PARTITION, { limit });
const gaps = ({ storage }: Reads, limit = 10) =>
  storage.openCoverageGaps(REPO_PARTITION, limit);
const pullOf = (number: number) => ({
  partition: REPO_PARTITION,
  target: pullTarget(number),
});

/** One request cut short without opening the circuit breaker. */
const cut = {
  kind: "remote-failure",
  cause: "unreachable",
  exhausted: false,
} as const;

const firstPage = { reviewThreads: list([{ isResolved: false }], "page-2") };

describe("growing wait after an unanswered pull request", () => {
  test("waits longer each time when one request of a pull request gets no answer, even while another pull on the same source succeeds", async () => {
    using reads = await openReads();
    const pull7 = pullOf(7);
    const pull8 = pullOf(8);
    const pull9 = pullOf(9);
    reads.answer("JigPull", ({ variables }) =>
      pullAnswer({ number: Number(variables.number) }),
    );
    expect(await reads.refresher.refresh(pull7)).toEqual(REFRESHED);
    expect(await reads.refresher.refresh(pull8)).toEqual(REFRESHED);
    expect(await reads.refresher.refresh(pull9)).toEqual(REFRESHED);

    // Pulls 7 and 8 both lose only their second request while pull 9 stays healthy.
    deliver(reads.storage, pull7);
    deliver(reads.storage, pull8);
    reads.answer("JigPull", ({ variables }) => {
      const number = Number(variables.number);
      if (number === 9) return pullAnswer({ number });
      return variables.threads === null
        ? pullAnswer({ number, ...firstPage })
        : cut;
    });
    expect(await pass(reads)).toMatchObject([
      {
        target: pull7.target,
        result: {
          kind: "unread",
          reason: "unreachable",
          holdUntilAtMs: reads.clock.wallMs() + MINUTE_MS,
        },
      },
      {
        target: pull8.target,
        result: {
          kind: "unread",
          reason: "unreachable",
          holdUntilAtMs: reads.clock.wallMs() + MINUTE_MS,
        },
      },
    ]);
    for (const minutes of [1, 2, 4, 8, 16, 32, 60]) {
      const half = Math.floor((minutes * MINUTE_MS) / 2);
      await reads.clock.advance(half);
      expect(await reads.refresher.refresh(pull9)).toEqual(REFRESHED);
      expect(await pass(reads)).toEqual([]);
      await reads.clock.advance(minutes * MINUTE_MS - half - 1);
      expect(await reads.refresher.refresh(pull9)).toEqual(REFRESHED);
      expect(await pass(reads)).toEqual([]);
      await reads.clock.advance(1);
      const nextHold =
        reads.clock.wallMs() + Math.min(HOUR_MS, minutes * 2 * MINUTE_MS);
      expect(await pass(reads)).toMatchObject([
        {
          target: pull7.target,
          result: {
            kind: "unread",
            reason: "unreachable",
            holdUntilAtMs: nextHold,
          },
        },
        {
          target: pull8.target,
          result: {
            kind: "unread",
            reason: "unreachable",
            holdUntilAtMs: nextHold,
          },
        },
      ]);
    }

    // Once the request answers, the pulls settle and a later failure starts at one minute again.
    reads.answer("JigPull", ({ variables }) =>
      pullAnswer({ number: Number(variables.number) }),
    );
    await reads.clock.advance(HOUR_MS);
    expect(await pass(reads)).toMatchObject([
      { target: pull7.target, result: REFRESHED },
      { target: pull8.target, result: REFRESHED },
    ]);
    expect(gaps(reads)).toEqual([]);
    reads.answer("JigPull", ({ variables }) =>
      variables.threads === null ? pullAnswer(firstPage) : cut,
    );
    deliver(reads.storage, pull7);
    expect(await pass(reads)).toMatchObject([
      {
        target: pull7.target,
        result: {
          kind: "unread",
          reason: "unreachable",
          holdUntilAtMs: reads.clock.wallMs() + MINUTE_MS,
        },
      },
    ]);
  });

  test.each(["pull", "issue"] as const)(
    "ends a growing unreachable wait after a general outage once another %s on the same source answers",
    async (recoveredBy) => {
      using reads = await openReads();
      const pull7 = pullOf(7);
      const pull8 = pullOf(8);
      const pull9 = pullOf(9);
      const pull10 = pullOf(10);
      reads.answer("JigPull", ({ variables }) =>
        pullAnswer({ number: Number(variables.number) }),
      );
      expect(await reads.refresher.refresh(pull7)).toEqual(REFRESHED);
      expect(await reads.refresher.refresh(pull8)).toEqual(REFRESHED);

      deliver(reads.storage, pull7);
      deliver(reads.storage, pull8);
      deliver(reads.storage, pull9);
      reads.answer("JigPull", ({ variables }) =>
        Number(variables.number) === 9 ? forbiddenPull : cut,
      );
      expect(await pass(reads)).toHaveLength(3);
      for (const minutes of [1, 2, 4, 8, 16]) {
        await reads.clock.advance(minutes * MINUTE_MS);
        expect(await pass(reads)).toHaveLength(3);
      }
      // Pulls 7 and 8 now wait 32 minutes for unreachable; pull 9 waits 32 minutes for not-visible.
      await reads.clock.advance(MINUTE_MS);
      expect(await pass(reads)).toEqual([]);

      // The source answers again on another pull or issue.
      reads.answer("JigPull", ({ variables }) =>
        Number(variables.number) === 9
          ? forbiddenPull
          : pullAnswer({ number: Number(variables.number) }),
      );
      reads.answer("JigIssue", () => issueAnswer({ number: 12 }));
      if (recoveredBy === "pull") {
        deliver(reads.storage, pull10);
        expect(await reads.refresher.refresh(pull10)).toEqual(REFRESHED);
      } else {
        expect(
          await reads.refresher.refresh({
            partition: ISSUE_PARTITION,
            target: issueTarget(String(REPO_ID), "12"),
          }),
        ).toEqual(REFRESHED);
      }

      // Waiting unreachable pulls are due for both pullsToRead and refreshPending;
      // non-unreachable holds stay in place.
      expect(
        reads.storage
          .pullsToRead(
            REPO_PARTITION,
            "example-owner/sample",
            reads.clock.wallMs(),
            ["person-501"],
          )
          .map(({ target }) => target),
      ).toEqual(
        recoveredBy === "pull"
          ? [pull10.target, pull7.target, pull8.target]
          : [pull7.target, pull8.target],
      );
      expect(await pass(reads)).toMatchObject([
        { target: pull7.target, result: REFRESHED },
        { target: pull8.target, result: REFRESHED },
      ]);
      expect(gaps(reads)).toMatchObject([{ ...pull9, reason: "not-visible" }]);
    },
  );

  test("recovers again when a brief good answer during a flaky outage is followed by more unreachable failures", async () => {
    using reads = await openReads();
    const pull7 = pullOf(7);
    const pull8 = pullOf(8);
    const pull10 = pullOf(10);
    deliver(reads.storage, pull7);
    deliver(reads.storage, pull8);
    reads.answer("JigPull", () => cut);
    expect(await pass(reads)).toHaveLength(2);
    for (const minutes of [1, 2, 4, 8, 16]) {
      await reads.clock.advance(minutes * MINUTE_MS);
      expect(await pass(reads)).toHaveLength(2);
    }
    // Brief blip: pull 10 succeeds, releasing pulls 7 and 8, but the outage resumes.
    reads.answer("JigPull", ({ variables }) =>
      Number(variables.number) === 10 ? pullAnswer({ number: 10 }) : cut,
    );
    deliver(reads.storage, pull10);
    expect(await reads.refresher.refresh(pull10)).toEqual(REFRESHED);
    expect(await pass(reads)).toMatchObject([
      {
        target: pull7.target,
        result: {
          kind: "unread",
          reason: "unreachable",
          holdUntilAtMs: reads.clock.wallMs() + MINUTE_MS,
        },
      },
      {
        target: pull8.target,
        result: {
          kind: "unread",
          reason: "unreachable",
          holdUntilAtMs: reads.clock.wallMs() + MINUTE_MS,
        },
      },
    ]);
    for (const minutes of [1, 2, 4]) {
      await reads.clock.advance(minutes * MINUTE_MS);
      expect(await pass(reads)).toHaveLength(2);
    }
    await reads.clock.advance(MINUTE_MS);
    expect(await pass(reads)).toEqual([]);

    // The real recovery wakes both pulls again.
    reads.answer("JigPull", ({ variables }) =>
      pullAnswer({ number: Number(variables.number) }),
    );
    deliver(reads.storage, pull10);
    expect(await reads.refresher.refresh(pull10)).toEqual(REFRESHED);
    expect(await pass(reads)).toMatchObject([
      { target: pull7.target, result: REFRESHED },
      { target: pull8.target, result: REFRESHED },
    ]);
    expect(gaps(reads)).toEqual([]);
  });

  test("ends a stored unreachable wait after a Hub restart once the source answers again, while keeping the wait before then", async () => {
    using reads = await openReads();
    const pull7 = pullOf(7);
    const pull8 = pullOf(8);
    const pull9 = pullOf(9);
    deliver(reads.storage, pull7);
    deliver(reads.storage, pull8);
    deliver(reads.storage, pull9);
    reads.answer("JigPull", () => cut);
    expect(await pass(reads)).toHaveLength(3);
    for (const minutes of [1, 2, 4, 8, 16]) {
      await reads.clock.advance(minutes * MINUTE_MS);
      expect(await pass(reads)).toHaveLength(3);
    }
    // A newer delivery lands for pull 9 before the restart.
    deliver(reads.storage, pull9);
    await reads.clock.advance(MINUTE_MS);

    // Restart with a fresh refresher over the same durable storage.
    const restarted = createSourceRefresher({
      storage: reads.storage,
      readers: [reads.github, reads.linear],
      nowMs: () => reads.clock.wallMs(),
    });
    // Before any good answer, pulls 7 and 8 still keep their stored 32-minute hold.
    expect(
      reads.storage.pendingSourceRefreshes(
        REPO_PARTITION,
        10,
        reads.clock.wallMs(),
      ),
    ).toMatchObject([{ target: pull9.target, holdUntilAtMs: null }]);

    // Once an issue on the same source answers, pulls 7 and 8 wake up while pull 9 stays first.
    reads.answer("JigIssue", () => issueAnswer({ number: 12 }));
    reads.answer("JigPull", ({ variables }) =>
      pullAnswer({ number: Number(variables.number) }),
    );
    expect(
      await restarted.refresh({
        partition: ISSUE_PARTITION,
        target: issueTarget(String(REPO_ID), "12"),
      }),
    ).toEqual(REFRESHED);
    expect(
      await restarted.refreshPending(REPO_PARTITION, { limit: 10 }),
    ).toMatchObject([
      { target: pull9.target, result: REFRESHED },
      { target: pull7.target, result: REFRESHED },
      { target: pull8.target, result: REFRESHED },
    ]);
    expect(gaps(reads)).toEqual([]);
  });

  test("spreads 200 pull requests across bounded passes after a general outage instead of reading all at once", async () => {
    using database = openIntakeStorage(memoryScratchRoot());
    const { storage } = database;
    let nowMs = 1_765_900_000_000;
    let down = true;
    let asked = 0;
    const reader: SourceReader = {
      subjectOf: () => ({
        kind: "repository",
        forgeId: FORGE,
        ownerId: String(OWNER_ID),
        repoId: String(REPO_ID),
      }),
      async read() {
        asked += 1;
        return down
          ? unread("unreachable")
          : { ok: true, value: { kind: "absent", authorityGeneration: 1 } };
      },
      async list() {
        return unread("outside-scope");
      },
    };
    const refresher = createSourceRefresher({
      storage,
      readers: [reader],
      nowMs: () => nowMs,
    });
    for (let number = 1; number <= 200; number += 1)
      deliver(storage, pullOf(number));
    const drainTwoPasses = async () => {
      const first = await refresher.refreshPending(REPO_PARTITION, {
        limit: 100,
      });
      const second = await refresher.refreshPending(REPO_PARTITION, {
        limit: 100,
      });
      return first.length + second.length;
    };
    // Build growing unreachable holds (1m -> 2m -> 4m -> 8m) for all 200 pulls.
    expect(await drainTwoPasses()).toBe(200);
    for (const minutes of [1, 2, 4]) {
      nowMs += minutes * MINUTE_MS;
      expect(await drainTwoPasses()).toBe(200);
    }
    nowMs += 30_000;
    expect(
      await refresher.refreshPending(REPO_PARTITION, { limit: 100 }),
    ).toEqual([]);

    // One good answer ends their holds without firing 200 reads during that answer.
    down = false;
    const pull201 = pullOf(201);
    deliver(storage, pull201);
    const before = asked;
    expect(await refresher.refresh(pull201)).toEqual({ kind: "absent" });
    expect(asked - before).toBe(1);

    // Normal bounded passes (100 per pass, 30 s apart) read all 200 within a minute.
    const firstPass = await refresher.refreshPending(REPO_PARTITION, {
      limit: 100,
    });
    expect(firstPass).toHaveLength(100);
    expect(firstPass.every(({ result }) => result.kind === "absent")).toBe(
      true,
    );
    nowMs += 30_000;
    const secondPass = await refresher.refreshPending(REPO_PARTITION, {
      limit: 100,
    });
    expect(secondPass).toHaveLength(100);
    expect(secondPass.every(({ result }) => result.kind === "absent")).toBe(
      true,
    );
    expect(
      await refresher.refreshPending(REPO_PARTITION, { limit: 100 }),
    ).toEqual([]);
    expect(storage.openCoverageGaps(REPO_PARTITION, 250)).toEqual([]);
  }, 30_000);

  test("ends an unreachable pull wait at once when a new delivery arrives", async () => {
    using reads = await openReads();
    deliver(reads.storage, PULL);
    reads.answer("JigPull", () => cut);
    expect(await pass(reads)).toMatchObject([
      {
        ...PULL,
        result: {
          kind: "unread",
          reason: "unreachable",
          holdUntilAtMs: reads.clock.wallMs() + MINUTE_MS,
        },
      },
    ]);
    for (const minutes of [1, 2]) {
      await reads.clock.advance(minutes * MINUTE_MS);
      expect(await pass(reads)).toMatchObject([
        { ...PULL, result: { kind: "unread", reason: "unreachable" } },
      ]);
    }
    // Now on a 4-minute wait; a new delivery ends it immediately.
    await reads.clock.advance(1_000);
    expect(await pass(reads)).toEqual([]);
    deliver(reads.storage, PULL);
    reads.answer("JigPull", () => pullAnswer());
    expect(await pass(reads)).toMatchObject([{ ...PULL, result: REFRESHED }]);
    expect(gaps(reads)).toEqual([]);
  });

  test("never counts an unanswered request as an answer or updates stored facts", async () => {
    using reads = await openReads();
    const pull8 = pullOf(8);
    reads.answer("JigPull", ({ variables }) =>
      pullAnswer({ number: Number(variables.number) }),
    );
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);

    // Put pull 8 on an outage wait, then fail only page 2 of pull 7.
    deliver(reads.storage, pull8);
    reads.answer("JigPull", () => cut);
    expect(await pass(reads)).toHaveLength(1);
    for (const minutes of [1, 2]) {
      await reads.clock.advance(minutes * MINUTE_MS);
      expect(await pass(reads)).toHaveLength(1);
    }
    deliver(reads.storage, PULL);
    const before = pullRow(reads);
    reads.answer("JigPull", ({ variables }) =>
      Number(variables.number) === 7 && variables.threads === null
        ? pullAnswer({ headRefOid: NEW_HEAD, ...firstPage })
        : cut,
    );
    expect(await reads.refresher.refresh(PULL)).toEqual({
      kind: "unread",
      reason: "unreachable",
      holdUntilAtMs: reads.clock.wallMs() + MINUTE_MS,
    });
    expect(pullRow(reads)).toEqual(before);
    expect(pullRow(reads)?.headSha).toBe(HEAD);
    expect(gaps(reads)).toMatchObject([
      { ...PULL, reason: "unreachable" },
      { ...pull8, reason: "unreachable" },
    ]);
    // Pull 7 getting no answer did not wake pull 8 either.
    expect(await pass(reads)).toEqual([]);

    // Once page 2 answers, pull 7 settles to the new head.
    reads.answer("JigPull", ({ variables }) =>
      pullAnswer({
        number: Number(variables.number),
        headRefOid: NEW_HEAD,
      }),
    );
    reads.answer("JigPullThreadReplay", ({ variables }) =>
      pullAnswer({
        number: Number(variables.number),
        headRefOid: NEW_HEAD,
        threadPage0: firstPage.reviewThreads,
      }),
    );
    await reads.clock.advance(MINUTE_MS);
    expect(await pass(reads)).toMatchObject([{ ...PULL, result: REFRESHED }]);
    expect(pullRow(reads)?.headSha).toBe(NEW_HEAD);
  });
});
