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
