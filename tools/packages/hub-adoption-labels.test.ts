// Scope: the labels of an adopted merge are read again right before the Hub
// offers its follow-up and before a host launches it. Labels that could not be
// read whole offer and launch nothing.
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { verifiedFollowupThreads } from "../../packages/hub/src/program/adoptions.ts";
import { startFollowups } from "../../packages/hub/src/program/followups.ts";
import { createRetryTurns } from "../../packages/hub/src/program/retry-turns.ts";
import type { RetryWait } from "../../packages/hub/src/storage/asked-retries.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  type Adoption,
  BOT,
  never,
  openAdoption,
} from "./hub-adoption-fixture.ts";
import { FORGE, OWNER_ID, REPO_ID } from "./hub-intake-fixture.ts";
import { forbiddenPull, list, success } from "./hub-read-fixture.ts";
import {
  MERGE,
  merged,
  PULL_WORK,
  REPO,
  show,
} from "./hub-takeover-fixture.ts";

const mergeOf = (on: Adoption) => {
  const at = on.at(1);
  return {
    ...BOT,
    ...merged,
    mergedAt: at,
    updatedAt: at,
    mergeCommit: {
      ...merged.mergeCommit,
      parents: list([{ oid: "d".repeat(40) }]),
    },
  };
};
/** GitHub shows one label and says that there are more. */
const cutLabels = { labels: list([{ name: "chore" }], "more") };

/** As many retries of issues as the host has slots. */
const WAITING = [21, 22, 23, 24].map(
  (number) => `issue:${FORGE}:${REPO_ID}:${number}`,
);
const withoutRoom = (on: Adoption) =>
  Object.assign(Object.create(on.store()), {
    declinedHosts: () => new Map([[on.host().hostId, "runner-busy"]]),
  }) as RecoveredHubStorage;

async function adopted() {
  const on = await openAdoption();
  await on.look();
  const more = mergeOf(on);
  await on.sees({ more });
  expect(on.followups()).toEqual([PULL_WORK]);
  return { on, more };
}

const threadsBeforeLaunch = (on: Adoption) => {
  const read = verifiedFollowupThreads(
    on.store(),
    on.source.refresher,
    FORGE,
    async () => ({ ok: true, value: undefined }),
    on.scratch.clock.now,
  );
  assert(read);
  return read(String(REPO_ID), 7, MERGE, never);
};

test("a merge whose labels were not read whole is not offered until they are", async () => {
  const { on, more } = await adopted();
  await using _on = on;
  await on.read({ more: { ...more, ...cutLabels } });
  expect(on.followups()).toEqual([]);
  expect(await on.offer("offerFollowup")).toMatchObject({
    code: "stale-evidence",
  });
  // The merged listing reads it again, though GitHub says nothing changed.
  show(on.reads, { more });
  on.reads.answer("JigMergedPulls", () =>
    success({
      repository: {
        databaseId: REPO_ID,
        owner: { databaseId: OWNER_ID },
        pullRequests: list([{ number: 7, ...more }]),
      },
    }),
  );
  on.scratch.advance(300_000);
  await on.look();
  expect(on.followups()).toEqual([PULL_WORK]);
});

test("a host's read before launch refuses labels it could not read whole", async () => {
  const { on, more } = await adopted();
  await using _on = on;
  expect(await on.offer("offerFollowup")).toMatchObject({ ok: true });
  const lease = await on.claim();
  assert(typeof lease === "object", String(lease));
  await threadsBeforeLaunch(on);
  on.scratch.advance(1_000);
  show(on.reads, { more: { ...more, ...cutLabels } });
  await expect(threadsBeforeLaunch(on)).rejects.toMatchObject({
    failure: { code: "stale-revision" },
  });
  expect(await on.reserveLaunch(lease)).toMatchObject({
    code: "stale-evidence",
  });
  await on.read({ more });
  expect(await on.reserveLaunch(lease)).toMatchObject({ ok: true });
});

/** The turns of retries that a person asked for before the loops began. */
function askedRetries(on: Adoption, workIds: readonly string[]) {
  const asked = workIds.map((workId) => ({
    workId,
    attempt: 1,
    askedAtMs: on.scratch.clock.now(),
  }));
  let kept: RetryWait[] = [];
  const turns = createRetryTurns({
    storage: {
      askedRetries: () => asked,
      quarantine: () => on.store().quarantine(),
      keepRetryWaits: async (pass, waits) => {
        if (pass === "followups")
          kept = waits.map((wait) => ({
            ...wait,
            sinceMs: on.scratch.clock.now(),
            reported: false,
          }));
        return { ok: true, changed: true, value: kept };
      },
      retryWaitReported: async () => ({ ok: true, changed: true }),
    } as Parameters<typeof createRetryTurns>[0]["storage"],
    clock: { wallMs: on.scratch.clock.now },
    onLongWait: () => undefined,
  });
  return { turns, waits: () => kept.map(({ workId }) => workId) };
}

/** Run the Hub's own follow-up loop for some looks, a second apart. */
async function offerLoop(
  on: Adoption,
  storage: RecoveredHubStorage = on.store(),
  looks = 10,
  retries?: ReturnType<typeof askedRetries>["turns"],
) {
  let left = looks;
  const over = Promise.withResolvers<void>();
  const before = on.reads.requests.length;
  await using _loop = startFollowups({
    storage,
    clock: {
      wallMs: on.scratch.clock.now,
      sleep: async (_ms, signal) => {
        on.scratch.advance(1_000);
        left -= 1;
        if (left > 0) return "elapsed" as const;
        over.resolve();
        await new Promise<void>((resolve) =>
          signal?.addEventListener("abort", () => resolve(), { once: true }),
        );
        return "aborted" as never;
      },
    },
    random: randomBytes,
    source: on.source,
    inTurn: on.inTurn,
    retries,
    onDefect: () => over.reject(new Error("a defect")),
  });
  await over.promise;
  return on.reads.requests
    .slice(before)
    .filter(({ operation }) => operation === "JigPullReadiness").length;
}

test("the Hub reads the labels again right before it offers", async () => {
  const { on } = await adopted();
  await using _on = on;
  expect(await offerLoop(on)).toBe(1);
  expect(typeof (await on.claim())).toBe("object");
});

test.each([
  ["a hold label", { labels: list([{ name: "jig:hold" }]) }],
  ["a cut label list", cutLabels],
] as const)(
  "%s that no delivery told of keeps the Hub from offering",
  async (_, change) => {
    const { on, more } = await adopted();
    await using _on = on;
    show(on.reads, { more: { ...more, ...change } });
    await offerLoop(on);
    expect(await on.claim()).toBe("not offered");
  },
);

test("a merge that cannot be read right before the offer is not offered", async () => {
  const { on } = await adopted();
  await using _on = on;
  on.reads.answer("JigPullReadiness", () => forbiddenPull);
  await offerLoop(on);
  expect(await on.claim()).toBe("not offered");
});

test("a refused offer does not make the Hub read the merge at every look", async () => {
  const { on } = await adopted();
  await using _on = on;
  const refusing = Object.assign(Object.create(on.store()), {
    offerFollowup: async () => ({ ok: false, code: "recovery-paused" }),
  }) as RecoveredHubStorage;
  expect(await offerLoop(on, refusing)).toBe(1);
});

test("a merge is not read for an offer while no host has room", async () => {
  const { on } = await adopted();
  await using _on = on;
  expect(await offerLoop(on, withoutRoom(on))).toBe(0);
});

test("a follow-up that a person asked to retry keeps its place while no host has room", async () => {
  const { on } = await adopted();
  await using _on = on;
  const { turns, waits } = askedRetries(on, [PULL_WORK]);
  expect(await offerLoop(on, withoutRoom(on), 10, turns)).toBe(0);
  expect(waits()).toEqual([PULL_WORK]);
  expect(turns.ahead(WAITING[0] ?? "")).toMatchObject([
    { workId: PULL_WORK, stage: "followup" },
  ]);
});

test("a merge is not read for an offer while the free slots are kept for retries", async () => {
  const { on } = await adopted();
  await using _on = on;
  const { turns } = askedRetries(on, WAITING);
  turns.begins("pickups");
  for (const workId of WAITING)
    turns.tried({ workId, repo: REPO, stage: "pickup" }, "hosts-busy");
  await turns.passed("pickups");
  expect(await offerLoop(on, on.store(), 10, turns)).toBe(0);
  expect(await on.claim()).toBe("not offered");
});

test("a stop during the read before an offer keeps the wait of a retry", async () => {
  const { on } = await adopted();
  await using _on = on;
  const { turns, waits } = askedRetries(on, [PULL_WORK]);
  await offerLoop(on, withoutRoom(on), 10, turns);
  expect(waits()).toEqual([PULL_WORK]);
  on.scratch.advance(60_000);
  const reading = Promise.withResolvers<void>();
  const loop = startFollowups({
    storage: on.store(),
    clock: {
      wallMs: on.scratch.clock.now,
      sleep: () => Promise.resolve("elapsed" as const),
    },
    random: randomBytes,
    source: {
      ...on.source,
      refresher: {
        ...on.source.refresher,
        refresh: (_target, signal) => {
          reading.resolve();
          return new Promise((resolve) =>
            signal?.addEventListener(
              "abort",
              () => resolve({ kind: "unread", reason: "aborted" } as never),
              { once: true },
            ),
          );
        },
      },
    },
    inTurn: on.inTurn,
    retries: turns,
    onDefect: () => undefined,
  });
  await reading.promise;
  await loop?.[Symbol.asyncDispose]();
  expect(waits()).toEqual([PULL_WORK]);
});
