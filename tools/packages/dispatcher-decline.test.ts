import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { createDispatch } from "../../packages/hub/src/program/dispatch.ts";
import { takeTurns } from "../../packages/hub/src/program/issue-offers.ts";
import { startPickups } from "../../packages/hub/src/program/pickups.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { eventually, openExecutionHost } from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { startSuite } from "./harness/suite.ts";
import { ISSUE } from "./hub-offers-fixture.ts";
import {
  baseAnswer,
  issueAnswer,
  list,
  openReads,
  REPOSITORY,
} from "./hub-read-fixture.ts";

test.skipIf(skipsIsolation("dispatcher decline"))(
  "a Codex-pinned issue is handed off to the second dispatcher before expiry",
  async () => {
    const suite = await startSuite({ managed: true });
    try {
      await using first = await openExecutionHost(
        suite,
        "declines-pin",
        {},
        undefined,
        {
          totalSlots: 2,
          liveRepo: ISSUE.repo,
        },
      );
      await using second = await first.peer("takes-pin", 1);
      first.configure(
        {},
        { runners: [{ name: "claude", slots: 2 }], limit: 2 },
      );
      second.planCodex({});
      second.configure(
        {},
        {
          runners: [
            {
              name: "codex",
              kind: "codex",
              model: "gpt-6.2-sol",
              signIn: second.path("codex-home"),
              slots: 1,
            },
          ],
        },
      );
      first.setIssue({ labels: [{ name: "runner:codex" }] });
      second.setIssue({ labels: [{ name: "runner:codex" }] });
      const storage = first.hub.hub;
      const forgeId = "github.com";
      await storage.addPartition(trackerPartition(forgeId));
      using reads = await openReads({
        storage,
        nowMs: first.clock.now,
        forgeId,
      });
      reads.answer("JigBase", () => baseAnswer(second.baseSha));
      reads.answer("JigIssue", () =>
        issueAnswer({ labels: list([{ name: "runner:codex" }]) }),
      );
      const options = {
        storage,
        source: {
          forgeId,
          repositories: [REPOSITORY],
          reader: reads.github,
          refresher: reads.refresher,
          scope: reads.scope,
        },
        inTurn: takeTurns(),
        random: randomBytes,
        clock: createSystemClock(),
        onDefect: () => {
          throw new Error("Offer scheduling failed");
        },
      };
      await using _scheduler = startPickups(options);
      first.start();
      second.start();
      const firstId = first.host.state.current().hostId;
      const secondId = second.host.state.current().hostId;
      await eventually("both dispatchers are in the feed", () =>
        [firstId, secondId].every(
          (id) => storage.feedAskedAt(id) !== undefined,
        ),
      );
      const offered = await createDispatch(options)(ISSUE);
      expect(offered.hostId).toBe(firstId);
      await eventually(
        "the Codex worker starts",
        () => second.codexCalls().find(({ call }) => call === "order"),
        10_000,
      );
      using db = new Database(first.hub.config.databasePath, {
        readonly: true,
      });
      expect(
        db.query("SELECT work_id,attempt_no,host_id FROM attempt").values(),
      ).toEqual([[offered.workId, 1, secondId]]);
    } finally {
      suite.stop();
    }
  },
  90_000,
);
