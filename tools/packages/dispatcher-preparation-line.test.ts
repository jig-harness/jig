// Scope: attempts that wait to have their workspace prepared, at the real host
// loop with real checkouts and setups. All of them are claimed at once; behind
// the claims one is prepared at a time, a repair round before other work, and
// one that is stopped while it waits spends no try.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "bun:test";
import type {
  Grant,
  HostHub,
  Renewal,
} from "../../packages/dispatcher/src/host/hub.ts";
import {
  type LoopPorts,
  runHost,
} from "../../packages/dispatcher/src/host/loop.ts";
import type { Offer } from "../../packages/dispatcher/src/host/slot.ts";
import { git } from "../plugin/artifact.ts";
import { eventually } from "./dispatcher-host-fixture.ts";
import { type FeedEvents, makeLoopHarness } from "./dispatcher-loop-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { openPullWorld, REPO } from "./hub-hold-rounds-fixture.ts";

const SLOW = 60_000;
const HOUR = 3_600_000;
const HOST = "1".repeat(32);
const REPAIR = "7";
const isSkipped = skipsIsolation("the preparation line");

/** A host with four places, whose setups each last until they are let go. */
async function openLine(
  more: Partial<LoopPorts> = {},
  options: { readonly repairHeadSha?: string } = {},
) {
  const local = await openPullWorld({
    jigYaml:
      "workspace:\n  setup: ['touch begun; while [ ! -e go ]; do sleep 0.02; done']\n",
  });
  const config = {
    ...local.config,
    limit: 4,
    runners: local.config.runners.map((runner) => ({ ...runner, slots: 4 })),
  };
  local.gh.set({
    rest: Object.fromEntries(
      [12, 13, 14].map((number) => [
        `issues/${number}`,
        {
          number,
          state: "open",
          title: "Test",
          body: "",
          repository_url: `https://api.github.com/repos/${REPO}`,
          labels: [],
        },
      ]),
    ),
  });
  const clock = {
    now: Date.now,
    sleep: (ms: number, signal?: AbortSignal) =>
      sleep(ms, undefined, signal ? { signal } : undefined),
  };
  const host = makeLoopHarness(config, clock);
  const claims: string[] = [];
  const ended: string[] = [];
  const releases: Record<string, string> = {};
  const lease = (workId: string) => workId.padStart(32, "0");
  const treeOf = (workId: string, file: string) =>
    join(config.attempts, lease(workId), "workspace", file);
  const { repo } = local;

  const offerOf = (workId: string): Offer => ({
    offerId: lease(workId),
    streamSeq: Number(workId),
    workId,
    repo: REPO,
    ...(workId === REPAIR
      ? {
          actionKind: "conflict.resolve",
          target: {
            targetKind: "pr-branch",
            prNumber: 7,
            branch: "topic",
            headSha: options.repairHeadSha ?? repo.headSha,
            baseSha: repo.baseSha,
          },
        }
      : {
          actionKind: "pickup",
          target: {
            targetKind: "pickup",
            itemId: workId,
            baseSha: repo.baseSha,
          },
        }),
    evidenceRevision: 1,
    evaluationGeneration: 1,
    grantRevision: 1,
    offerExpiresAtMs: Date.now() + HOUR,
  });

  const hub = {
    ...host.ports.hub,
    hostId: () => HOST,
    async claim({ workId }: Parameters<HostHub["claim"]>[0]): Promise<Grant> {
      claims.push(workId);
      const { target } = offerOf(workId);
      const endsAtMs = Date.now() + HOUR;
      return {
        instanceId: config.instance,
        hostId: HOST,
        incarnation: "boot",
        workId,
        attempt: 1,
        leaseId: lease(workId),
        authorityGeneration: 1,
        evidenceRevision: 1,
        evaluationGeneration: 1,
        grantRevision: 1,
        leaseExpiresAtMs: endsAtMs,
        endsAtMs,
        serverTimeMs: Date.now(),
        target,
      };
    },
    renew: async ({ leaseId }: Grant): Promise<Renewal> => ({
      leaseId,
      status: "renewed",
      endsAtMs: Date.now() + HOUR,
    }),
    release: async ({ workId }: Grant, reason: string) => {
      releases[workId] = reason;
      return Date.now();
    },
    gcCandidates: async (repository: string) => ({
      repo: repository,
      serverTimeMs: Date.now(),
      candidates: [],
    }),
  } satisfies HostHub;

  const stop = new AbortController();
  const done = runHost(
    {
      ...host.ports,
      signIn: { CLAUDE_CODE_OAUTH_TOKEN: "test-token" },
      ledger: {
        perform: async () => ({ state: "refused" }),
        exited: async () => undefined,
        recover: async () => undefined,
      },
      log: (event, details) => {
        if (
          (event === "released" || event === "left-to-lapse") &&
          details &&
          "workId" in details &&
          typeof details.workId === "string"
        )
          ended.push(details.workId);
      },
      ...more,
      hub,
    },
    stop.signal,
  );
  /** The works whose setup runs now. A finished one leaves with its tree. */
  const preparing = () =>
    ["12", "13", "14", REPAIR].filter(
      (workId) =>
        existsSync(treeOf(workId, "begun")) &&
        !existsSync(treeOf(workId, "go")),
    );
  return {
    repo,
    claims,
    ended,
    releases,
    preparing,
    async offer(...workIds: string[]) {
      await eventually("the feed is polled", () => host.polls() > 0);
      const events = workIds.map((workId) => ({
        kind: "work.offered",
        v: 1,
        id: lease(workId),
        payload: offerOf(workId),
      }));
      host.tickFeed(events as unknown as FeedEvents);
    },
    claimed: (count: number) =>
      eventually(`${count} claims`, () => claims.length === count),
    /** The one that is prepared next, once an earlier one is let go. */
    async next() {
      await eventually("a setup runs", () => preparing().length > 0);
      const [workId = "", ...others] = preparing();
      expect(others).toEqual([]);
      return workId;
    },
    letGo: (workId: string) => writeFileSync(treeOf(workId, "go"), ""),
    async shutDown() {
      stop.abort();
      await done;
    },
    async [Symbol.asyncDispose]() {
      stop.abort();
      await done;
      await local[Symbol.asyncDispose]();
    },
  };
}

test.skipIf(isSkipped)(
  "all are claimed at once and prepared one at a time, the repair round first",
  async () => {
    await using line = await openLine();
    await line.offer("12", "13", "14", REPAIR);
    await line.claimed(4);
    const order: string[] = [];
    while (order.length < 4) {
      const workId = await line.next();
      order.push(workId);
      // Long enough for a second setup to begin beside this one.
      await sleep(200);
      expect(line.preparing()).toEqual([workId]);
      line.letGo(workId);
    }
    expect(order).toEqual(["12", REPAIR, "13", "14"]);
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a stop spends no try of those that wait for their turn",
  async () => {
    await using line = await openLine();
    await line.offer("12", "13", REPAIR);
    await line.claimed(3);
    expect(await line.next()).toBe("12");
    await line.shutDown();
    expect(line.releases).toMatchObject({
      13: "host-shutdown",
      [REPAIR]: "host-shutdown",
    });
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a round that waits for GitHub holds up neither a claim nor a setup",
  async () => {
    const answer = Promise.withResolvers<undefined>();
    await using line = await openLine({
      conflictRefusal: async ({ workId }) =>
        workId === REPAIR ? await answer.promise : undefined,
    });
    try {
      await line.offer(REPAIR, "12");
      await line.claimed(2);
      expect(await line.next()).toBe("12");
      answer.resolve(undefined);
      line.letGo("12");
      expect(await line.next()).toBe(REPAIR);
    } finally {
      answer.resolve(undefined);
    }
  },
  SLOW,
);

test.skipIf(isSkipped)(
  "a refused fetch ends as a failure and not as a stop",
  async () => {
    const missingSha = "a".repeat(40);
    await using line = await openLine({}, { repairHeadSha: missingSha });
    git(line.repo.clone, ["config", "remote.origin.uploadpack", "false"]);
    await line.offer(REPAIR);
    await line.claimed(1);
    await eventually("the attempt ends", () => line.ended.includes(REPAIR));
    expect(line.releases[REPAIR]).toBe("refused-before-launch");
  },
  SLOW,
);
