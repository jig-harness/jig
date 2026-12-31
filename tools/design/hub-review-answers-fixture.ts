// Scope: a pull request with review comments, a round that answers them, and the
// rows that the Hub keeps of both, as the tests of the kept answers read them.
import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import { expect } from "bun:test";
import type {
  ReadThread,
  RecoveredHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import type { WorkResult } from "../../packages/hub/src/storage/result.ts";
import { isRecord } from "../../lib/record.ts";
import { REPO, WORK } from "./hub-storage-older-base-fixture.ts";
import {
  accepted,
  databaseAt,
  grant,
  ownerEnrollment,
} from "./hub-storage-fixture.ts";
import { pull, pullRead, readCommit, sha } from "./hub-storage-read-fixture.ts";
import {
  type Fixture,
  initial,
  offerToRunner,
  open,
  recoveryFixture,
  runner,
} from "./hub-storage-recovery-fixture.ts";

export { WORK };
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
/** Noon, so that a day has room on both sides. */
export const NOON = Temporal.Instant.from(
  "2026-12-20T12:00:00Z",
).epochMilliseconds;
export const MIDNIGHT = NOON - 12 * HOUR;
export const HEAD = sha("a");
export const NEXT_HEAD = sha("b");

/** The digest of a Hub whose key is this word. */
export const digestWith =
  (key: string) =>
  (
    kind: "thread" | "version" | "pull",
    partition: string,
    value: string,
  ): string =>
    createHmac("sha256", key)
      .update(JSON.stringify([kind, partition, value]))
      .digest("hex");
export const digestOf = digestWith("this hub");
/** What stands for a thread of the pull. */
export const mark = (threadId: string) =>
  digestOf("thread", pull.partition, threadId);
/** What the row of a comment says of its pull. No two rows say the same. */
export const pullMark = (threadId: string, target = pull.target) =>
  digestOf("pull", pull.partition, JSON.stringify([target, mark(threadId)]));
/** What stands for a version of the pull. */
export const versionMark = (headSha: string) =>
  digestOf("version", pull.partition, headSha);

export type Kind = ReadThread["raisedBy"];
/** A thread as a read of the pull shows it. */
export const thread = (
  threadId: string,
  raisedBy?: Kind,
  {
    atMs = NOON,
    headSha = HEAD as string | null,
  }: { atMs?: number; headSha?: string | null } = {},
): ReadThread => ({
  threadId,
  resolved: false,
  ...(raisedBy && { raisedBy }),
  comments: [
    {
      commentId: `comment-${threadId}`,
      author: "some-login",
      createdAtMs: atMs,
      headSha,
    },
  ],
});

type Proposal = Extract<WorkResult, { resultKind: "proposal" }>;
export type Given = NonNullable<Proposal["reviewAnswers"]>;

interface Stored {
  readonly p: string;
  readonly entity: string;
  readonly revision: number;
  readonly binding: string;
  readonly occurred_ms: number;
  readonly body: Record<string, unknown>;
}
type Database = Pick<Fixture, "db">;

/** Every kept row of comments and answers, those of attempts last. */
export const kept = ({ db }: Database): Stored[] =>
  db
    .query<Omit<Stored, "body"> & { body: string }, []>(
      `SELECT p,entity,revision,binding,occurred_ms,body FROM event_record
        WHERE family='review-answers' ORDER BY p,entity,revision`,
    )
    .all()
    .map((row) => {
      const body: unknown = JSON.parse(row.body);
      assert(isRecord(body), "expected a kept row to hold an object");
      return {
        ...row,
        revision: Number(row.revision),
        occurred_ms: Number(row.occurred_ms),
        body,
      };
    });
export const answered = (f: Database) =>
  kept(f).filter(({ p }) => p === "work");
export const seen = (f: Database) => kept(f).filter(({ p }) => p !== "work");
export const answersOf = (f: Database, attempt = 1) =>
  answered(f).find(({ revision }) => revision === attempt)?.body;
export const seenOf = (f: Database, threadId: string) =>
  seen(f).find(({ entity }) => entity === mark(threadId))?.body;

/** A Hub that serves one pull, whose rounds a test offers as it needs them. */
export async function reviewedPull(
  reviewDigest: typeof digestOf | null = digestOf,
) {
  const f = recoveryFixture();
  const clock = { ms: NOON };
  const expiresAtMs = NOON + 900 * DAY;
  ownerEnrollment(
    f.db,
    { ...grant, subject: runner.hostId, expiresAtMs },
    REPO,
  );
  const config = {
    ...f.config,
    repositories: [{ repositoryId: "repository", repoId: REPO }],
    ...(reviewDigest && { reviewDigest }),
  };
  let hub: RecoveredHubStorage = await open(
    { ...f, config },
    { now: () => clock.ms },
  );
  await offerToRunner(hub, runner, expiresAtMs);
  let sent = 0;

  /** A read of the pull that shows these threads, or null and those that it
   * shows whole beside one that it doesn't. */
  const read = async (
    threads: readonly ReadThread[] | null,
    headSha = HEAD,
    reviewThreadsShown?: readonly ReadThread[],
  ) => {
    expect(
      await hub.recordTrustedRead(
        readCommit(
          hub.captureSourceTarget(pull),
          [
            {
              ...pullRead({ repo: REPO, observedAtMs: clock.ms, headSha }),
              repositoryId: "repository",
            },
          ],
          {
            sourceUpdatedAtMs: clock.ms,
            reviewThreads: threads,
            ...(reviewThreadsShown && { reviewThreadsShown }),
          },
        ),
      ),
    ).toEqual(accepted);
  };

  await read([]);

  /** Offer and claim one attempt that is given these threads. */
  const round = async (
    attempt: number,
    points: readonly string[],
    { task = "review.respond" }: { task?: string } = {},
  ) => {
    for (;;) {
      const position = hub.nextSourceInvalidation(pull.partition);
      if (!position) break;
      expect(await hub.applySourceInvalidation(position)).toEqual(accepted);
      expect(await hub.confirmSourceInvalidation(position, clock.ms)).toEqual(
        accepted,
      );
    }
    const offerId = `round-${attempt}`;
    expect(
      await hub.recordWorkOffer({
        ...runner,
        workId: WORK,
        offerId,
        target: WORK,
        evidenceRevision: attempt,
        evaluation: 2 * attempt,
        remaining: 5,
        expiresAtMs,
        targets: [
          {
            kind: "branch",
            sourceInstanceId: "forge",
            repositoryId: "repository",
            ref: `refs/heads/${offerId}`,
          },
        ],
        inputs: [
          {
            ...pull,
            watermark: hub.captureSourceTarget(pull).watermark,
          },
        ],
      }),
    ).toEqual(accepted);
    expect(
      await hub.claimWork({
        ...runner,
        workId: WORK,
        offerId,
        expectedEvidenceRevision: attempt,
        evaluationGeneration: 2 * attempt,
        authorityGeneration: 1 + hub.fence.recoveryEpoch,
        id: `claim-${attempt}`,
        idempotencyKey: `claim-${attempt}`,
        leaseId: String(attempt).repeat(32),
        expiresAtMs,
      }),
    ).toMatchObject({ ok: true, changed: true });
    // As the Hub's own offer of a repair round has it.
    f.db.run(
      "UPDATE offer SET payload=json_set(payload,'$.round',json(?)) WHERE offer_id=?",
      [
        JSON.stringify({
          task,
          repo: REPO,
          prNumber: 7,
          branch: "change",
          headSha: HEAD,
          baseSha: sha("c"),
          points: points.map((id) => ({ id, revision: 1 })),
          checks: [],
        }),
        offerId,
      ],
    );
  };

  const report = (result: Record<string, unknown>, attempt: number) => {
    sent += 1;
    return hub.recordWorkResult({
      id: `result-${sent}`,
      authorityGeneration: 1 + hub.fence.recoveryEpoch,
      nowMs: clock.ms,
      hostId: runner.hostId,
      result: {
        idempotencyKey: `result-${sent}`,
        workId: WORK,
        attempt,
        leaseId: String(attempt).repeat(32),
        evidenceRevision: attempt,
        completedAtMs: clock.ms,
        ...result,
      } as WorkResult,
    });
  };
  /** Hand in a proposal with these answers, or without the field. */
  const propose = (
    reviewAnswers: Given | undefined,
    {
      attempt = 1,
      ...rest
    }: { attempt?: number; patchDigest?: string; completedAtMs?: number } = {},
  ) =>
    report(
      {
        resultKind: "proposal",
        outcome: "proposed",
        ...(reviewAnswers && { reviewAnswers }),
        ...rest,
      },
      attempt,
    );

  return {
    f,
    clock,
    hub: () => hub,
    read,
    round,
    propose,
    say: async (...given: Parameters<typeof propose>) =>
      expect(await propose(...given)).toMatchObject({ ok: true }),
    /** End the attempt, so that another one can begin. */
    end: async (attempt = 1) =>
      expect(
        await report({ resultKind: "terminal", outcome: "completed" }, attempt),
      ).toMatchObject({ ok: true }),
    async settle() {
      for (const partition of hub.measuredPartitions())
        for (;;) {
          const step = await hub.maintainMeasurements(partition);
          assert(step.ok, "expected upkeep to go on");
          if (!step.changed && !("more" in step)) break;
        }
    },
    async purge(repositoryId = "repository") {
      expect(
        await hub.purgeMeasurements({
          repositoryId,
          repoId: `owner/${repositoryId}`,
        }),
      ).toMatchObject({ ok: true });
    },
    /** The same Hub again, a copy of its database, or one with another key. */
    async reopen({
      databasePath,
      key,
    }: {
      databasePath?: string;
      key?: string;
    } = {}) {
      await hub.stop();
      const fence = await f.anchor.readCoordinator(initial.instanceId);
      assert(fence.ok, "no fence");
      hub = await open(
        {
          ...f,
          config: {
            ...config,
            ...(databasePath && { databasePath }),
            ...(key && { reviewDigest: digestWith(key) }),
          },
        },
        {
          now: () => clock.ms,
          expectedFence: fence.value,
          reason: databasePath ? "restore" : "reconcile",
        },
      );
    },
    copyAt: (path: string) => ({ db: databaseAt(path, { readonly: true }) }),
    [Symbol.dispose]() {
      hub[Symbol.dispose]();
      f[Symbol.dispose]();
    },
  };
}
export type Reviewed = Awaited<ReturnType<typeof reviewedPull>>;
