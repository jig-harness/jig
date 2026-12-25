// Scope: how much input came from the prompt cache, read from Hub storage and
// asked over a real Hub: by the model a run used most, a run reported twice
// counted once, a count nobody stated left out, and nothing told to a viewer
// of a part of the fleet or of the repositories.
import { expect, test } from "bun:test";
import { sliceWorkRead } from "../../packages/hub/src/storage/work-read-rows.ts";
import {
  CACHE_USE_PATH,
  type HealthCachingReply,
  isHealthCachingReply,
} from "../../packages/protocol/src/cache-use.ts";
import {
  enrollmentScratch,
  openHub,
} from "../packages/hub-enrollment-fixture.ts";
import { ALICE, ask, browser, frame } from "../packages/hub-viewer-requests.ts";
import {
  ALPHA,
  BETA,
  DAY,
  deliveryOf,
  lineOf,
  type MeasuredHub,
  NOON,
  runOf,
  startedHub,
  usageOf,
} from "./hub-measurement-fixture.ts";
import { recoveryFixture } from "./hub-storage-recovery-fixture.ts";

/** A report as a test states it, which the fixture's terminal type may not name. */
const asResult = (report: Readonly<Record<string, unknown>>) =>
  report as Parameters<MeasuredHub["report"]>[1];

const line = (
  model: string,
  inputTokens: number,
  cacheReadTokens?: number,
  cacheWriteTokens?: number,
) =>
  lineOf({
    model,
    inputTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  });

const cacheUse = ({ hub, clock }: MeasuredHub) =>
  hub.readViewer(
    () => clock.ms,
    (storage, turn) => sliceWorkRead(storage.cacheUse(), turn),
  );

test("a run counts once, under the model it used most, with what it stated", async () => {
  using f = recoveryFixture();
  const m = await startedHub(f);
  using _hub = m.hub;
  expect(await cacheUse(m)).toEqual({
    repositories: [],
    sinceMs: NOON - 7 * DAY,
    models: [],
    modelsLeftOut: 0,
  });

  // Its proposal and its end both state the run.
  const first = {
    runEvidence: runOf("run:a"),
    usage: {
      ...usageOf(line("small", 40, 0, 0), line("large", 10, 900, 90)),
      modelCalls: 7,
      cacheMisses: 2,
    },
  };
  expect(
    await m.report(
      ALPHA,
      asResult({
        ...first,
        resultKind: "proposal",
        outcome: "proposed",
        patchDigest: `sha256:${"7".repeat(64)}`,
      }),
    ),
  ).toMatchObject({ ok: true });
  expect(await m.report(ALPHA, asResult(first))).toMatchObject({ ok: true });
  // An older host: neither calls nor lost caches.
  expect(
    await m.report(
      BETA,
      asResult({
        runEvidence: runOf("run:b"),
        usage: usageOf(line("large", 100, 300)),
      }),
    ),
  ).toMatchObject({ ok: true });
  // A run that does not say what it read from the cache.
  const silent = deliveryOf("issue:forge:repository:20", "repository", "c");
  await m.startAttempt(silent, 1, [ALPHA.issue]);
  expect(
    await m.report(
      silent,
      asResult({
        runEvidence: runOf("run:c"),
        usage: { ...usageOf(line("large", 5_000)), modelCalls: 9 },
      }),
    ),
  ).toMatchObject({ ok: true });
  // A report that names no run may hold the cached part in its input.
  const unnamed = deliveryOf("issue:forge:repository:21", "repository", "d");
  await m.startAttempt(unnamed, 1, [ALPHA.issue]);
  expect(
    await m.report(
      unnamed,
      asResult({
        runEvidence: undefined,
        usage: usageOf(line("large", 9_000, 9_000)),
      }),
    ),
  ).toMatchObject({ ok: true });

  expect((await cacheUse(m)).models).toEqual([
    {
      provider: "anthropic",
      model: "large",
      runs: 3,
      statedRuns: 2,
      cachedTokens: 900 + 300,
      freshTokens: 10 + 90 + 40 + 100,
      calledRuns: 1,
      calls: 7,
      calledFreshTokens: 140,
      watchedRuns: 1,
      losingRuns: 1,
      losses: 2,
    },
  ]);

  // The repositories a reader must see: by ID and by work partition.
  expect([...(await cacheUse(m)).repositories].sort()).toEqual([
    "other",
    'repo:["forge","other"]',
    'repo:["forge","repository"]',
    "repository",
  ]);

  // One model stated in two lines counts by their sum.
  const split = deliveryOf("issue:forge:repository:22", "repository", "e");
  await m.startAttempt(split, 1, [ALPHA.issue]);
  expect(
    await m.report(
      split,
      asResult({
        runEvidence: runOf("run:e"),
        usage: usageOf(
          line("other", 100, 0),
          line("split", 60, 0),
          line("split", 0, 60),
        ),
      }),
    ),
  ).toMatchObject({ ok: true });
  expect((await cacheUse(m)).models.map(({ model }) => model)).toEqual([
    "large",
    "split",
  ]);

  // The read gives way after each line, of a proposal too, and after each run.
  const pauses = await m.hub.readViewer(
    () => m.clock.ms,
    async (storage) => [...storage.cacheUse()].length,
  );
  expect(pauses).toBe(6 + 3 + 3 + 1);

  m.clock.ms = NOON + 8 * DAY;
  expect((await cacheUse(m)).models).toEqual([]);
});

test("health.caching answers a viewer of the whole fleet and withholds from one who misses a repository", async () => {
  using scratch = enrollmentScratch();
  const repositories = [
    { repositoryId: "12345", repoId: "sample/widgets" },
    { repositoryId: "67890", repoId: "sample/other" },
  ];
  await using hub = await openHub(scratch, "health-caching", { repositories });
  const read = async (
    repoIds: string[],
    fleetScope: "all" | "none",
    payload: object = {},
  ) => {
    await hub.admin.allowViewer({
      viewer: ALICE,
      capabilities: ["health.read"],
      repositories: repoIds,
      fleetScope,
      lifetimeMs: 90 * DAY,
      actor: "operator",
    });
    return ask(
      hub,
      "feed",
      CACHE_USE_PATH,
      await browser(hub),
      frame("health.caching", payload),
    );
  };
  const both = repositories.map(({ repoId }) => repoId);
  const full = await read(both, "all");
  expect(full.status).toBe(200);
  const payload = full.payload as unknown as HealthCachingReply["payload"];
  expect(payload).toMatchObject({ withheld: false, models: [] });
  expect(
    isHealthCachingReply({
      kind: "health.caching",
      v: 1,
      id: "reply",
      replyTo: "request",
      payload,
    }),
  ).toBe(true);
  expect((await read(["sample/widgets"], "all")).payload).toMatchObject({
    withheld: true,
  });
  expect((await read(both, "none")).status).toBe(403);
  expect((await read(both, "all", { days: 7 })).status).toBe(400);
});
