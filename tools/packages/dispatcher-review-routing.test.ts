import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { openPullWorld, REPO, ROUND } from "./hub-hold-rounds-fixture.ts";
import { list } from "./hub-read-fixture.ts";

test.each([
  {
    name: "a small review",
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
  async ({ text, otherFile, busy, tier, runner }) => {
    await using world = await openPullWorld({
      jigYaml: tier
        ? "dispatch:\n  review_size: {max_lines: 2, max_files: 1}\n"
        : "{}\n",
      prFiles: { "README.md": text, ...(otherFile ? { "empty.txt": "" } : {}) },
      runners: [
        { name: "quick", kind: "claude", tiers: ["simple"] },
        { name: "general", kind: "claude" },
      ],
    });
    const held = busy
      ? world.seats.take("quick", { stage: "review", tier: "simple" })
      : undefined;
    try {
      if (busy) expect(held?.runner().name).toBe("quick");
      const thread = {
        id: "thread-1",
        isResolved: false,
        comments: {
          totalCount: 1,
          nodes: [
            { authorAssociation: "MEMBER", author: { __typename: "User" } },
          ],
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
      expect(
        await world.store.offerRound({ workId: ROUND, ...world.hostTerm() }),
      ).toMatchObject({ ok: true });
      const taken = await world.attempts.take(await world.nextOffer());
      assert(
        typeof taken === "object" && "ended" in taken,
        JSON.stringify(taken),
      );
      await taken.ended;
      expect(world.events).toContainEqual({
        event: "started",
        details: expect.objectContaining({
          runner,
          reason: expect.stringContaining(
            `Chose ${runner} for ${tier ? `${tier} ` : ""}review`,
          ),
        }),
      });
    } finally {
      held?.leave();
    }
  },
);
