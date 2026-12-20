import { expect, test } from "bun:test";
import {
  type DrivePublication,
  type DrivePublisher,
  publishDriveRound,
} from "./publish.ts";

const headSha = "a".repeat(40);
const nextHead = "b".repeat(40);
const pr = {
  prNumber: 23,
  branch: "work/23",
  headSha,
  baseSha: "c".repeat(40),
  mergeableState: "clean" as const,
};
const thread = { threadId: "RT_1", threadRevision: 3 };
const reply = { ...thread, body: "Fixed this in the round.", resolve: true };
const request: DrivePublication = {
  frozen: {
    snapshotId: "d".repeat(32),
    workId: "pull:23",
    repo: "example/project",
    evidenceRevision: 7,
    authorityGeneration: 1,
    observedAtMs: 42,
    pr,
    threads: [{ ...thread, resolved: false }],
  },
  patch: {
    expectedHeadSha: headSha,
    commitSha: nextHead,
    patchDigest: `sha256:${"e".repeat(64)}`,
  },
  review: { outcomes: [{ ...thread, disposition: "fixed" }], replies: [reply] },
};

const replyOnly: DrivePublication = {
  frozen: request.frozen,
  review: {
    outcomes: [{ ...thread, disposition: "replied" }],
    replies: [reply],
  },
};

function fakePublisher(remoteHead = headSha) {
  const effects: Parameters<DrivePublisher["perform"]>[0][] = [];
  const writes: Parameters<DrivePublisher["writeThread"]>[1][] = [];
  const pushCalls: number[] = [];
  const applied = {
    kind: "forge-write-applied",
    forgeRecordId: "comment-42",
    observedAtMs: 42,
  } as const;
  const settled = new Map<
    string,
    Extract<Awaited<ReturnType<DrivePublisher["perform"]>>, object>
  >();
  const publisher: DrivePublisher = {
    async perform(effect, handOver) {
      const key = JSON.stringify(effect);
      const known = settled.get(key);
      if (known) return known;
      effects.push(effect);
      const result = await handOver();
      if (!("applied" in result)) return undefined;
      settled.set(key, result.applied);
      return result.applied;
    },
    async pushExisting(target, prNumber) {
      pushCalls.push(prNumber);
      if (remoteHead !== target.expectedHeadSha)
        return {
          refused: {
            kind: "git-lease-rejected",
            reason: "head moved",
            refusedAtMs: 42,
          },
        };
      remoteHead = target.expectedNewHeadSha;
      return {
        applied: {
          kind: "git-push-applied",
          observedCommitSha: remoteHead,
          observedAtMs: 42,
        },
      };
    },
    async writeThread(_target, guard) {
      writes.push(guard);
      return guard.headSha === remoteHead
        ? { applied }
        : {
            refused: {
              kind: "forge-http-rejected",
              httpStatus: 409,
              reason: "head moved",
              refusedAtMs: 42,
            },
          };
    },
  };
  return { publisher, effects, writes, pushCalls };
}

test("reserve the existing branch push, then reserve a reply and its resolution", async () => {
  const { publisher, effects, writes, pushCalls } = fakePublisher();
  expect(await publishDriveRound(request, publisher)).toBe("published");
  expect(await publishDriveRound(request, publisher)).toBe("published");
  expect(pushCalls).toEqual([23]);
  expect(effects).toMatchObject([
    {
      effectKind: "git.push",
      target: {
        repo: "example/project",
        branch: pr.branch,
        expectedHeadSha: headSha,
        expectedNewHeadSha: nextHead,
      },
    },
    {
      effectKind: "forge.write",
      target: { action: "reply-thread", prNumber: 23, ...thread },
    },
    {
      effectKind: "forge.write",
      target: { action: "resolve-thread", prNumber: 23, ...thread },
    },
  ]);
  expect(writes).toMatchObject([
    { branch: pr.branch, headSha: nextHead, body: reply.body },
    { branch: pr.branch, headSha: nextHead, replyRecordId: "comment-42" },
  ]);
});

test("a stale branch prevents publication and an unsettled reply prevents resolution", async () => {
  const stale = fakePublisher("f".repeat(40));
  expect(await publishDriveRound(request, stale.publisher)).toBe("incomplete");
  expect(stale.writes).toEqual([]);
  expect(await publishDriveRound(replyOnly, stale.publisher)).toBe(
    "incomplete",
  );
  expect(stale.effects).toHaveLength(2);
  expect(stale.effects[1]?.target).toMatchObject({ action: "reply-thread" });
});

test("reply-only publication leaves a human-owned thread untouched", async () => {
  const { publisher, effects } = fakePublisher();
  expect(
    await publishDriveRound(
      {
        ...replyOnly,
        review: {
          outcomes: [{ ...thread, disposition: "needs-human" }],
          replies: [reply],
        },
      },
      publisher,
    ),
  ).toBe("owner");
  expect(effects).toEqual([]);
  expect(await publishDriveRound(replyOnly, publisher)).toBe("published");
  expect(effects).toHaveLength(2);
});

test("a mismatched thread revision is rejected before the push", async () => {
  const { publisher, effects } = fakePublisher();
  expect(
    await publishDriveRound(
      {
        ...request,
        review: {
          outcomes: [{ ...thread, disposition: "fixed" }],
          replies: [{ ...reply, threadRevision: 4 }],
        },
      },
      publisher,
    ),
  ).toBe("incomplete");
  expect(effects).toEqual([]);
});

test("a valid fixed outcome without a reply can still publish its patch", async () => {
  const { publisher, effects } = fakePublisher();
  expect(
    await publishDriveRound(
      {
        ...request,
        review: {
          outcomes: [{ ...thread, disposition: "fixed" }],
          replies: [],
        },
      },
      publisher,
    ),
  ).toBe("published");
  expect(effects.map(({ effectKind }) => effectKind)).toEqual(["git.push"]);
});

test("publishing a partial fix still hands a human outcome to the owner", async () => {
  const { publisher, effects } = fakePublisher();
  expect(
    await publishDriveRound(
      {
        ...request,
        review: {
          outcomes: [{ ...thread, disposition: "needs-human" }],
          replies: [],
        },
      },
      publisher,
    ),
  ).toBe("owner");
  expect(effects.map(({ effectKind }) => effectKind)).toEqual(["git.push"]);
});

test("a thread called fixed without a patch is neither answered nor resolved", async () => {
  const { patch: _patch, ...noPatch } = request;
  const { publisher, effects } = fakePublisher();
  expect(await publishDriveRound(noPatch, publisher)).toBe("incomplete");
  expect(effects).toEqual([]);
});
