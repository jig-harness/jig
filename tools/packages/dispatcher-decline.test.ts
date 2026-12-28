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

type Host = Awaited<ReturnType<typeof openExecutionHost>>;

/** Two dispatchers of one Hub: the first with two Claude slots, which the Hub
 * prefers, and the second with one Codex slot. The work must reach the second
 * as its first attempt. */
async function handOff(
  names: readonly [string, string],
  { labels, memory }: { labels: { name: string }[]; memory?: object },
  started: (first: ReturnType<Host["start"]>) => Promise<void>,
) {
  const suite = await startSuite({ managed: true });
  try {
    await using first = await openExecutionHost(
      suite,
      names[0],
      {},
      undefined,
      {
        totalSlots: 2,
        liveRepo: ISSUE.repo,
        repositories: [
          { repositoryId: REPOSITORY.repositoryId, repoId: ISSUE.repo },
        ],
      },
    );
    await using second = await first.peer(names[1], 1);
    first.configure(
      {},
      { runners: [{ name: "claude", slots: 2 }], limit: 2 },
      memory ? { memory } : {},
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
    first.setIssue({ labels });
    second.setIssue({ labels });
    await using hub = await pickups(first, second, labels);
    const loop = first.start();
    second.start();
    await started(loop);
    await hub.inFeed();
    const offered = await hub.dispatch();
    await eventually(
      "the Codex worker starts",
      () => second.codexCalls().find(({ call }) => call === "order"),
      10_000,
    );
    expect(hub.attempts()).toEqual([[offered.workId, 1, hub.secondId]]);
    expect(first.slots()).toEqual([]);
    return { offered, firstId: hub.firstId };
  } finally {
    suite.stop();
  }
}

test.skipIf(skipsIsolation("dispatcher decline"))(
  "a Codex-pinned issue is handed off to the second dispatcher before expiry",
  async () => {
    const { offered, firstId } = await handOff(
      ["declines-pin", "takes-pin"],
      { labels: [{ name: "runner:codex" }] },
      async () => undefined,
    );
    expect(offered.hostId).toBe(firstId);
  },
  90_000,
);

test.skipIf(skipsIsolation("dispatcher decline"))(
  "a host whose memory does not cover an agent claims nothing, and the other host takes the work",
  async () => {
    await handOff(
      ["short-of-memory", "has-memory"],
      {
        labels: [{ name: "small" }],
        // No machine has a terabyte free for each agent.
        memory: { perAgentMiB: 1_048_576, keepFreeMiB: 1024 },
      },
      async (first) => {
        expect(await first.event("memory-room")).toMatchObject({ agents: 0 });
      },
    );
  },
  90_000,
);
