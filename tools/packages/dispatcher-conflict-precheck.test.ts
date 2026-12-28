// Scope: real-dispatcher + real Hub + real HTTP bare git repository proof of
// part 1b of #5486: merge-tree precheck before launch, roundConflictGone with 0
// launches / 0 pushes / 0 tries, immediate review.respond handoff, tip
// conflict-gone standing wait, lost-answer replay, and older-Hub fallback.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { gitRepository } from "../../packages/dispatcher/src/publisher/git.ts";
import { hubResults } from "../../packages/dispatcher/src/publisher/results.ts";
import type { WorkResultRequest } from "@jig/protocol/contract";
import { openForge } from "./first-run-forge.ts";
import { openRoundHost, TOKEN } from "./dispatcher-round-host-fixture.ts";
import { REPO, ROUND, readAtHead } from "./hub-rounds-fixture.ts";

const MINUTE = 60_000;

async function openPrecheckWorld(options?: {
  readonly dropFirstResult?: boolean;
}) {
  // Base A has README.md ("Sample\n"). PR branch `topic` edits README.md.
  // main moves to B0 (conflicting README.md), then B1 (reverts README.md + adds BASE_ONLY.md).
  const world = await openRoundHost({
    folder: "jig-conflict-precheck-",
    dropFirstResult: options?.dropFirstResult,
    makeBases(forge) {
      const base0 = forge.commit("main", "conflicting base\n", "README.md");
      expect(forge.conflicts("topic", "main")).toBe(true);
      forge.commit("main", "The sample.\n", "README.md");
      const base1Clean = forge.commit("main", "base only\n", "BASE_ONLY.md");
      expect(forge.conflicts("topic", "main")).toBe(false);
      return { base0, base1Clean };
    },
  });
  const { forge, headSha, bases, on, harness, enrolled, enrolledHost } = world;
  let cursor: string | null = null;

  async function readConflict(
    tipSha: string,
    comparedSha: string,
    threads: Record<string, number> = {},
  ) {
    await on.read(threads, {
      ...readAtHead(headSha),
      headRef: {
        target: {
          oid: headSha,
          statusCheckRollup: {
            contexts: {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
      mergeable: "CONFLICTING",
      mergeStateStatus: "DIRTY",
      baseRefOid: comparedSha,
      baseRef: { target: { oid: tipSha, file: null } },
      potentialMergeCommit: null,
    });
  }

  const askFeed = () =>
    on.hub.hub.feedAsked(
      enrolled.hostId,
      true,
      false,
      enrolled.grantRevision,
      false,
      true,
    );

  async function offerAndTake() {
    askFeed();
    const offered = await on.hub.hub.offerRound({
      hostId: enrolled.hostId,
      boot: enrolledHost.state.current().incarnation,
      grantRevision: enrolled.grantRevision,
      workId: ROUND,
      offerId: randomBytes(16).toString("hex"),
      lifetimeMs: 60_000,
    });
    expect(offered).toMatchObject({ ok: true });
    const batch = await world.host.hub.feed(
      cursor,
      AbortSignal.timeout(10_000),
    );
    cursor = batch.cursor;
    const event = batch.events.find((e) => e.kind === "work.offered");
    assert(event && event.kind === "work.offered", "expected work.offered");
    const taken = await world.host.attempts.take(event.payload);
    assert(
      typeof taken === "object" && taken !== null && "ended" in taken,
      "expected host to accept offer",
    );
    await taken.ended;
  }

  return {
    forge,
    ...bases,
    on,
    harness,
    readConflict,
    askFeed,
    offerAndTake,
    work: world.work,
    restartHost: () => world.restartHost(),
    [Symbol.asyncDispose]: () => world[Symbol.asyncDispose](),
  };
}

test("git.hasConflict checks real bare git merges (conflict, clean diverged, ancestor, and moved head)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-has-conflict-"));
  try {
    const forge = openForge(join(dir, "forge"), REPO, TOKEN);
    try {
      const head = forge.fork("topic", "pr change\n");
      const base0 = forge.commit("main", "base conflict\n", "README.md");
      const git = gitRepository(
        join(dir, "pub"),
        REPO,
        {
          committer: { name: "Jig", email: "jig@example.test" },
          forge: { api: `${forge.server}/api/v3`, git: forge.server },
        },
        () => TOKEN,
      );
      // Real conflict -> true
      await git.prepare("main", base0, "moved");
      expect(
        await git.hasConflict(
          "topic",
          head,
          base0,
          AbortSignal.timeout(10_000),
        ),
      ).toBe(true);

      // Base reverts conflict and adds unrelated file -> clean diverged -> false
      forge.commit("main", "The sample.\n", "README.md");
      const base1 = forge.commit("main", "other\n", "OTHER.md");
      await git.prepare("main", base1, "moved");
      expect(
        await git.hasConflict(
          "topic",
          head,
          base1,
          AbortSignal.timeout(10_000),
        ),
      ).toBe(false);

      // PR branch moved before fetch -> throws PublicationProblem (not false!)
      forge.commit("topic", "newer pr\n", "EXTRA.md");
      await expect(
        git.hasConflict("topic", head, base1, AbortSignal.timeout(10_000)),
      ).rejects.toThrow("The pull request's branch moved");
    } finally {
      forge.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("git.hasConflict finds a conflict that the branch's merge attributes hide, and one that only they make", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-has-conflict-"));
  const forge = openForge(join(dir, "forge"), REPO, TOKEN);
  try {
    const lines = Array.from({ length: 30 }, (_, at) => `line ${at}`);
    const having = (at: number, text: string) =>
      `${lines.with(at, text).join("\n")}\n`;
    forge.commit("main", having(0, "line 0"), "LIST.md");
    forge.fork("topic", "pr change\n");
    forge.commit("topic", "The sample.\n", "README.md");
    forge.commit("topic", having(2, "pr"), "LIST.md");
    const git = gitRepository(
      join(dir, "pub"),
      REPO,
      {
        committer: { name: "Jig", email: "jig@example.test" },
        forge: { api: `${forge.server}/api/v3`, git: forge.server },
      },
      () => TOKEN,
    );
    const look = async (attributes: string, base: string) => {
      const head = forge.commit("topic", attributes, ".gitattributes");
      await git.prepare("main", base, "moved");
      const signal = AbortSignal.timeout(10_000);
      return await git.hasConflict("topic", head, base, signal);
    };
    const apart = forge.commit("main", having(27, "base"), "LIST.md");
    expect(await look("LIST.md text\n", apart)).toBe(false);
    expect(await look("LIST.md -merge\n", apart)).toBe(true);
    const same = forge.commit("main", having(2, "base"), "LIST.md");
    expect(await look("LIST.md merge=union\n", same)).toBe(true);
  } finally {
    forge.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Rows 9 & 10: real dispatcher precheck finds older-base conflict gone (0 launches, 0 pushes, 0 tries) and immediately queues review.respond", async () => {
  await using w = await openPrecheckWorld();
  await w.readConflict(w.base1Clean, w.base0, { "thread-1": 1 });
  w.askFeed();
  expect(w.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: {
      task: "conflict.resolve",
      baseSha: w.base1Clean,
      comparedBaseSha: w.base0,
    },
  });

  await w.offerAndTake();
  // Precheck found no conflict: 0 launches, 0 pushes, 0 conflict tries, review.respond queued immediately!
  expect(existsSync(w.harness.launchedFile)).toBe(false);
  expect(w.forge.pushes).toBe(0);
  expect(w.work()?.repair?.newest).toBeUndefined();
  expect(w.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: {
      task: "review.respond",
      points: [{ id: "thread-1", revision: 1 }],
    },
  });

  // Row 10: Without open threads, base moves B1 -> B2 -> B3 citing B0 start nothing.
  for (let i = 0; i < 3; i += 1) {
    const nextBase = w.forge.commit("main", `extra ${i}\n`, `EXTRA-${i}.md`);
    await w.readConflict(nextBase, w.base0, {});
    expect(w.work()?.repair?.decision).toEqual({ kind: "none" });
  }
  expect(w.forge.pushes).toBe(0);
  expect(existsSync(w.harness.launchedFile)).toBe(false);
});

test("Row 5 + Row 8 (real conflict launches): tip conflict gone waits 1h then hands off; real conflict launches agent", async () => {
  await using w = await openPrecheckWorld();
  // Tip CONFLICTING (base1Clean) when actual git merge is clean, no threads.
  await w.readConflict(w.base1Clean, w.base1Clean, {});
  await w.offerAndTake();
  expect(existsSync(w.harness.launchedFile)).toBe(false);
  expect(w.forge.pushes).toBe(0);
  expect(w.work()?.repair?.newest).toBeUndefined();
  expect(w.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "conflict-gone",
  });

  // Re-read records the standing wait, and 1 hour later it hands off to a person.
  await w.readConflict(w.base1Clean, w.base1Clean, {});
  w.on.scratch.advance(59 * MINUTE);
  await w.readConflict(w.base1Clean, w.base1Clean, {});
  expect(w.work()?.repair?.decision).toEqual({
    kind: "wait",
    reason: "conflict-gone",
  });
  w.on.scratch.advance(MINUTE);
  expect(w.work()?.repair?.decision).toMatchObject({
    kind: "person",
    reason: "wait-expired",
    waitingFor: "conflict-gone",
  });

  // Row 8: Now base really conflicts with PR again (new commit on main editing README.md).
  const conflictingTip = w.forge.commit("main", "real conflict\n", "README.md");
  await w.readConflict(conflictingTip, w.base0, {});
  // New comparedBase B0 != base1Clean (which was cleared) -> conflict.resolve runs and LAUNCHES the stub harness!
  await w.offerAndTake();
  expect(existsSync(w.harness.launchedFile)).toBe(true);
});

test("lost HTTP answer on roundConflictGone replays cleanly after host restart with 0 launches and 0 tries", async () => {
  await using w = await openPrecheckWorld({ dropFirstResult: true });
  await w.readConflict(w.base1Clean, w.base0, { "thread-1": 1 });
  await w.offerAndTake();
  expect(existsSync(w.harness.launchedFile)).toBe(false);
  expect(w.forge.pushes).toBe(0);
  expect(w.work()?.repair?.newest).toBeUndefined();
  expect(w.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "review.respond" },
  });
  // Restart host and confirm state remains clean.
  w.restartHost();
  expect(w.work()?.repair?.decision).toMatchObject({
    kind: "round",
    round: { task: "review.respond" },
  });
});

test("older Hub (42-44) rejecting roundConflictGone receives olderForms fallback with roundComparisonMoved: true", async () => {
  const seen: WorkResultRequest["payload"][] = [];
  const send = hubResults(
    {
      signed: async (_path: string, { payload }: WorkResultRequest) => {
        seen.push(payload);
        if ("roundConflictGone" in payload)
          throw new HubRefusal("invalid-request", "unknown field");
      },
    } as unknown as Parameters<typeof hubResults>[0],
    () => ({}) as ReturnType<Parameters<typeof hubResults>[1]>,
  );
  await send({
    idempotencyKey: "end:conflict-gone:1",
    workId: ROUND,
    attempt: 1,
    leaseId: "a".repeat(32),
    resultKind: "terminal",
    outcome: "failed",
    roundConflictGone: true,
    evidenceRevision: 1,
    summary:
      "The base branch now merges into the pull request without conflicts",
    completedAtMs: 1_765_900_040_000,
  });
  expect(seen).toHaveLength(2);
  expect(seen[0]).toMatchObject({ roundConflictGone: true });
  expect("roundConflictGone" in (seen[1] ?? {})).toBe(false);
  expect(seen[1]).toMatchObject({ roundComparisonMoved: true });
});
