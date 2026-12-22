// A runner limited to some repositories, through the dispatcher and the Hub.
import { Database } from "bun:sqlite";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { eventually, openExecutionHost } from "./dispatcher-host-fixture.ts";
import { openPullWorld, ROUND } from "./hub-hold-rounds-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import { list } from "./hub-read-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { planAgent, USAGE_LINE } from "./harness/session.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { hex, workIdOf } from "./hub-offer-fixture.ts";

const SLOW = 90_000;

type World = Awaited<ReturnType<typeof openExecutionHost>>;

describe.skipIf(skipsIsolation("runner repositories"))(
  "a runner's repositories",
  () => {
    let suite: Suite;
    beforeAll(async () => {
      suite = await startSuite({ managed: true });
    }, SLOW);
    afterAll(() => suite?.stop());
    beforeEach(() =>
      planAgent(suite, {
        files: {},
        stdout: USAGE_LINE,
        stays: "until signalled",
      }),
    );

    const query = (world: World, sql: string) => {
      using db = new Database(world.hub.config.databasePath, {
        readonly: true,
      });
      return db.query(sql).values();
    };

    test(
      "work of a repository that no runner serves waits, and Work says why",
      async () => {
        await using world = await openExecutionHost(suite, "unserved");
        world.configure(
          {},
          { runners: [{ name: "lib", slots: 1, repositories: ["acme/lib"] }] },
          { repositories: { "acme/lib": world.path("lib") } },
        );
        const unplaced = () =>
          JSON.parse(
            String(
              query(
                world,
                "SELECT json_extract(details,'$.payload.unplacedWork') FROM observation WHERE source='host-status' ORDER BY revision DESC LIMIT 1",
              )[0]?.[0] ?? "[]",
            ),
          );
        const loop = world.start();
        await loop.event("following");
        await world.offer({ item: 21, offerId: hex("1") });
        await eventually("the reason", () => unplaced().length === 1);
        expect(unplaced()).toEqual([
          {
            workId: workIdOf(21),
            reason:
              "No runner is available for pickup because lib does not serve acme/app.",
          },
        ]);
        expect(query(world, "SELECT work_id FROM effect")).toEqual([]);
      },
      SLOW,
    );
  },
);

test("a runner limited to another repository takes no review round or follow-up", async () => {
  await using world = await openPullWorld({
    runner: {
      name: "only",
      kind: "claude",
      repositories: ["example-owner/other"],
    },
  });
  const reason = (stage: string) =>
    `No runner is available for ${stage} because only does not serve example-owner/sample.`;
  const thread = {
    id: "thread-1",
    isResolved: false,
    comments: {
      totalCount: 1,
      nodes: [{ authorAssociation: "MEMBER", author: { __typename: "User" } }],
    },
  };
  await world.readPull({ reviewThreads: { ...list([thread]), totalCount: 1 } });
  const offered = [
    await world.store.offerRound({ workId: ROUND, ...world.hostTerm() }),
  ];
  expect(await world.attempts.take(await world.nextOffer())).toMatchObject({
    reason: "policy-refused",
  });
  await world.readIssueOnHub([]);
  await world.readPull({
    state: "MERGED",
    mergeCommit: { oid: world.repo.mergeSha },
  });
  expect(world.store.followupsToOffer(FORGE, String(REPO_ID))).toEqual([ROUND]);
  offered.push(
    await world.store.offerFollowup({ workId: ROUND, ...world.hostTerm() }),
  );
  expect(await world.attempts.take(await world.nextOffer())).toMatchObject({
    reason: "policy-refused",
  });
  expect(offered).toMatchObject([{ ok: true }, { ok: true }]);
  expect(world.launches()).toBe(0);
  expect(world.events).toMatchObject([
    { event: "runner-unavailable", details: { reason: reason("review") } },
    { event: "runner-unavailable", details: { reason: reason("followup") } },
  ]);
});
