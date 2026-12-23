import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { openPullWorld, REPO, ROUND } from "./hub-hold-rounds-fixture.ts";
import { list } from "./hub-read-fixture.ts";

async function prepareReview(world: Awaited<ReturnType<typeof openPullWorld>>) {
  const thread = {
    id: "thread-1",
    isResolved: false,
    comments: {
      totalCount: 1,
      nodes: [{ authorAssociation: "MEMBER", author: { __typename: "User" } }],
    },
  };
  await world.readPull({
    reviewThreads: { ...list([thread]), totalCount: 1 },
  });
  world.gh.set({
    graphql: [
      {
        data: {
          nodes: [
            {
              id: thread.id,
              path: "README.md",
              line: 1,
              pullRequest: {
                number: 7,
                state: "OPEN",
                labels: list([]),
                repository: { nameWithOwner: REPO },
              },
              comments: {
                nodes: [
                  {
                    author: { login: "reviewer" },
                    body: "Please fix",
                    createdAt: "2026-12-16T10:00:00Z",
                  },
                ],
              },
            },
          ],
        },
      },
    ],
  });
}

test.each([
  {
    name: "a small review on an independently advanced base",
    advancedBase: true,
    text: "short\n",
    busy: false,
    tier: "simple",
    runner: "quick",
  },
  {
    name: "a conflict repair on a small change",
    repair: true,
    text: "short\n",
    busy: false,
    tier: "simple",
    runner: "quick",
  },
  {
    name: "a review above the line limit",
    text: "one\ntwo\nthree\n",
    busy: false,
    tier: "standard",
    runner: "general",
  },
  {
    name: "a review above the line limit even with a binary diff attribute",
    binaryAttribute: true,
    text: "one\ntwo\nthree\n",
    busy: false,
    tier: "standard",
    runner: "general",
  },
  {
    name: "a review whose PR changes the base's size policy",
    prPolicy: "dispatch:\n  review_size: {max_lines: 20, max_files: 5}\n",
    text: "one\ntwo\nthree\n",
    busy: false,
    tier: "standard",
    runner: "general",
  },
  {
    name: "a small review with unrestricted runners",
    unrestricted: true,
    text: "short\n",
    busy: false,
    tier: "simple",
    runner: "quick",
  },
  {
    name: "a review above the file limit",
    text: "short\n",
    otherFile: true,
    busy: false,
    tier: "standard",
    runner: "general",
  },
  {
    name: "a review without repository bounds",
    text: "one\ntwo\nthree\n",
    busy: false,
    tier: undefined,
    runner: "quick",
  },
  {
    name: "a small review with the quick runner full",
    text: "short\n",
    busy: true,
    tier: "simple",
    runner: "general",
  },
])(
  "routes $name in one pass",
  async ({
    text,
    otherFile,
    busy,
    tier,
    runner,
    advancedBase,
    binaryAttribute,
    prPolicy,
    unrestricted,
    repair,
  }) => {
    const bounds = "dispatch:\n  review_size: {max_lines: 2, max_files: 1}\n";
    await using world = await openPullWorld({
      jigYaml: advancedBase
        ? "dispatch:\n  review_size: {max_lines: 1, max_files: 1}\n"
        : tier
          ? bounds
          : "{}\n",
      prFiles: {
        "README.md": text,
        ...(otherFile ? { "empty.txt": "" } : {}),
        ...(prPolicy ? { ".config/jig.yaml": prPolicy } : {}),
      },
      ...(advancedBase
        ? {
            baseOnlyFiles: {
              "base-only.txt": "new on base\n",
              ".config/jig.yaml": bounds,
            },
          }
        : {}),
      ...(binaryAttribute
        ? { baseOnlyFiles: { ".gitattributes": "README.md -diff\n" } }
        : {}),
      runners: [
        {
          name: "quick",
          kind: "claude",
          ...(unrestricted ? {} : { tiers: ["simple"] }),
        },
        { name: "general", kind: "claude" },
      ],
    });
    const held = busy
      ? world.seats.take("quick", { stage: "review", tier: "simple" })
      : undefined;
    try {
      if (busy) expect(held?.runner().name).toBe("quick");
      if (repair) {
        await world.readPull({ mergeable: "CONFLICTING" });
        world.gh.set({ rest: { "pulls/7": { state: "open", labels: [] } } });
      } else {
        await prepareReview(world);
      }
      expect(
        await world.store.offerRound({ workId: ROUND, ...world.hostTerm() }),
      ).toMatchObject({ ok: true });
      const taken = await world.attempts.take(await world.nextOffer());
      assert(
        typeof taken === "object" && "ended" in taken,
        JSON.stringify(taken),
      );
      await taken.ended;
      const reason = expect.stringContaining(
        `Chose ${runner} for ${tier ? `${tier} ` : ""}${repair ? "repair" : "review"}`,
      );
      expect(world.launchTargets).toMatchObject([
        { route: { runner, ...(tier ? { tier } : {}) }, runnerChoice: reason },
      ]);
      expect(world.events).toContainEqual({
        event: "started",
        details: expect.objectContaining({
          runner,
          reason,
        }),
      });
    } finally {
      held?.leave();
    }
  },
);
