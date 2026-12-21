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

/** Pickups of the live repository from a faked forge, as the Hub schedules
 * them, for two dispatchers of one Hub. */
async function pickups(
  first: Awaited<ReturnType<typeof openExecutionHost>>,
  second: Awaited<ReturnType<typeof openExecutionHost>>,
  labels: readonly { name: string }[],
) {
  const storage = first.hub.hub;
  const forgeId = "github.com";
  await storage.addPartition(trackerPartition(forgeId));
  const reads = await openReads({ storage, nowMs: first.clock.now, forgeId });
  reads.answer("JigBase", () => baseAnswer(second.baseSha));
  reads.answer("JigIssue", () => issueAnswer({ labels: list(labels) }));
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
  const scheduler = startPickups(options);
  const firstId = first.host.state.current().hostId;
  const secondId = second.host.state.current().hostId;
  return {
    firstId,
    secondId,
    dispatch: () => createDispatch(options)(ISSUE),
    inFeed: () =>
      eventually("both dispatchers are in the feed", () =>
        [firstId, secondId].every(
          (id) => storage.feedAskedAt(id) !== undefined,
        ),
      ),
    attempts() {
      using db = new Database(first.hub.config.databasePath, {
        readonly: true,
      });
      return db
        .query("SELECT work_id,attempt_no,host_id FROM attempt")
        .values();
    },
    async [Symbol.asyncDispose]() {
      await scheduler?.[Symbol.asyncDispose]();
      reads[Symbol.dispose]();
    },
  };
}

/** A second host that runs Codex in a single slot. */
function runsCodex(second: Awaited<ReturnType<typeof openExecutionHost>>) {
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
}

const codexStarts = (second: Awaited<ReturnType<typeof openExecutionHost>>) =>
  eventually(
    "the Codex worker starts",
    () => second.codexCalls().find(({ call }) => call === "order"),
    10_000,
  );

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
        { totalSlots: 2, liveRepo: ISSUE.repo },
      );
      await using second = await first.peer("takes-pin", 1);
      first.configure(
        {},
        { runners: [{ name: "claude", slots: 2 }], limit: 2 },
      );
      runsCodex(second);
      const pinned = [{ name: "runner:codex" }];
      first.setIssue({ labels: pinned });
      second.setIssue({ labels: pinned });
      await using hub = await pickups(first, second, pinned);
      first.start();
      second.start();
      await hub.inFeed();
      const offered = await hub.dispatch();
      expect(offered.hostId).toBe(hub.firstId);
      await codexStarts(second);
      expect(hub.attempts()).toEqual([[offered.workId, 1, hub.secondId]]);
    } finally {
      suite.stop();
    }
  },
  90_000,
);

test.skipIf(skipsIsolation("dispatcher decline"))(
  "a host whose memory does not cover an agent claims nothing, and the other host takes the work",
  async () => {
    const suite = await startSuite({ managed: true });
    try {
      await using first = await openExecutionHost(
        suite,
        "short-of-memory",
        {},
        undefined,
        { totalSlots: 2, liveRepo: ISSUE.repo },
      );
      await using second = await first.peer("has-memory", 1);
      // No machine has a terabyte free for each agent.
      first.configure(
        {},
        { runners: [{ name: "claude", slots: 2 }], limit: 2 },
        { memory: { perAgentMiB: 1_048_576, keepFreeMiB: 1024 } },
      );
      runsCodex(second);
      await using hub = await pickups(first, second, [{ name: "small" }]);
      const short = first.start();
      second.start();
      expect(await short.event("memory-room")).toMatchObject({ agents: 0 });
      await hub.inFeed();
      const offered = await hub.dispatch();
      await codexStarts(second);
      expect(hub.attempts()).toEqual([[offered.workId, 1, hub.secondId]]);
      expect(first.slots()).toEqual([]);
    } finally {
      suite.stop();
    }
  },
  90_000,
);
