// Scope: the labels of an adopted merge are read again right before the Hub
// offers its follow-up and before a host launches it. Labels that could not be
// read whole offer and launch nothing.
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { expect, test } from "bun:test";
import { verifiedFollowupThreads } from "../../packages/hub/src/program/adoptions.ts";
import { startFollowups } from "../../packages/hub/src/program/followups.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  type Adoption,
  BOT,
  never,
  openAdoption,
} from "./hub-adoption-fixture.ts";
import { FORGE, OWNER_ID, REPO_ID } from "./hub-intake-fixture.ts";
import { forbiddenPull, list, success } from "./hub-read-fixture.ts";
import { MERGE, merged, PULL_WORK, show } from "./hub-takeover-fixture.ts";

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
    async () => undefined,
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

/** Run the Hub's own follow-up loop for some looks, a second apart. */
async function offerLoop(
  on: Adoption,
  storage: RecoveredHubStorage = on.store(),
  looks = 10,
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
  const full = Object.assign(Object.create(on.store()), {
    declinedHosts: () => new Map([[on.host().hostId, "runner-busy"]]),
  }) as RecoveredHubStorage;
  expect(await offerLoop(on, full)).toBe(0);
});
