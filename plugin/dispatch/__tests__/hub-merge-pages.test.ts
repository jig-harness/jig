/**
 * dispatch: how an enrolled tick asks the hub for its window's merges
 * (`lib/hub-forge.ts`): in pages small enough for the host to accept, from
 * the copy alone, and under the tick's own bound.
 */
import { describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import {
  type HubReads,
  MERGE_READ_TARGETS,
  readHubMerges,
} from "../lib/hub-forge.ts";
import { type HubHeld, type HubTick, unheldBook } from "../lib/hub-tick.ts";
import type { TickReceipt } from "../receipts.ts";
import { openPr, TICK_CONFIG, TICK_STAGES, world } from "./fixtures.ts";
import {
  fromCopy,
  heldCopy,
  holdHubCredentials,
  publishConfig,
  signedHub,
} from "./hub-copy-fixture.ts";
import { account, machineFile } from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";

describe("the merges' pages", () => {
  it("name at most a fifth of a read's targets each, and carry the tick's bound", async () => {
    const now = currentMs();
    const pulls = Array.from({ length: 25 }, (_, at) => at + 1);
    const fact = (value: unknown) => ({ value, confirmedAt: now });
    const repo: HubHeld = {
      target: "repo",
      open: true,
      confirmedAt: now,
      facts: {
        recentMerges: fact(pulls),
        mergesSince: fact(0),
        recentMergeTimes: fact(
          Object.fromEntries(pulls.map((pull) => [String(pull), now])),
        ),
      },
    };
    const bound = {
      deadline: now + 1_000,
      signal: new AbortController().signal,
    };
    const asked: unknown[][] = [];
    const hub: Pick<HubTick, "read"> = {
      read: async (targets, ...rest) => {
        asked.push([targets.length, ...rest]);
        return null;
      },
    };
    await readHubMerges(
      hub,
      "example-org/example-repo",
      repo,
      { start: "2026-01-01T00:00:00Z", owed: new Map() },
      bound,
    );
    expect(MERGE_READ_TARGETS).toBe(10);
    expect(asked).toEqual(
      [10, 10, 5].map((size) => [size, 0, undefined, "merges", bound]),
    );
  });

  it("names a missing merge's reason from the merges' reads alone, whatever the open pulls' read said of it", async () => {
    const now = currentMs();
    const repository = "example-org/example-repo";
    const fact = (value: unknown) => ({ value, confirmedAt: now });
    const repo: HubHeld = {
      target: "repo",
      open: true,
      confirmedAt: now,
      facts: {
        recentMerges: fact([5]),
        mergesSince: fact(0),
        recentMergeTimes: fact({ "5": now }),
      },
    };
    const target = { kind: "pull" as const, repository, pull: 5 };
    const book = unheldBook();
    // The open pulls' read, beside the merges', answered PR #5 stale.
    book.remember(
      repository,
      [target],
      {
        targets: [{ target: "pull:5", open: true, confirmedAt: 1, facts: {} }],
        failures: [{ index: 0, code: "unreachable", cause: "refresh-late" }],
      },
      now,
      undefined,
    );
    const hub: HubReads = {
      read: async (targets, notOlderThan, _active, part) => {
        const slots = targets.map(() => null);
        book.remember(
          repository,
          targets,
          { targets: slots },
          notOlderThan,
          part,
        );
        return slots;
      },
      unheld: book.get,
    };
    const merges = await readHubMerges(hub, repository, repo, {
      start: "2026-01-01T00:00:00Z",
      owed: new Map(),
    });
    expect(!merges.ok && merges.failure.reason).toBe(
      "the hub holds no copy of merged PR #5 inside its bound: the hub holds no copy of it",
    );
  });

  it("serves 350 merged copies through bounded pages alongside open pulls", async () => {
    const w = world();
    const hour = 60 * 60_000;
    const now = currentMs();
    const createdAt = isoFromMs(now - 3 * hour);
    const mergedAt = isoFromMs(now - hour);
    const firstMerge = 100;
    const mergeCount = 350;
    // Slow enough that 35 pages at eight wide need more time than one call's
    // window, so a page queued behind the pool must keep its own budget.
    const mergePageMs = 450;
    const makePull = (number: number) => ({
      ...openPr(number, `feature/${number}`),
      baseRefOid: "b".repeat(40),
      author: { login: "maintainer" },
      createdAt,
      updatedAt: createdAt,
    });
    const merges = Array.from({ length: mergeCount }, (_, at) => ({
      ...makePull(firstMerge + at),
      mergedAt,
      updatedAt: mergedAt,
      // The first page exceeds the wire limit and needs a continuation.
      body: at < MERGE_READ_TARGETS ? "x".repeat(120_000) : "",
    }));
    w.setConfig(TICK_CONFIG);
    withOrigin(w);
    publishConfig(w, TICK_CONFIG);
    w.setPrs("open", [makePull(1), makePull(2)]);
    w.setPrs("merged", merges);

    let activeMerges = 0;
    let peakMerges = 0;
    let openInFlight = false;
    let overlapped = false;
    const serve = fromCopy(heldCopy(w));
    const hub = signedHub(async (targets) => {
      const pull = targets[0]?.pull;
      if (pull === undefined) return serve(targets);
      if (pull < firstMerge) {
        openInFlight = true;
        overlapped ||= activeMerges > 0;
        try {
          // Give the open page a realistic round trip while merges arrive.
          await Bun.sleep(80);
          return serve(targets);
        } finally {
          openInFlight = false;
        }
      }
      activeMerges++;
      peakMerges = Math.max(peakMerges, activeMerges);
      overlapped ||= openInFlight;
      try {
        await Bun.sleep(mergePageMs);
        return serve(targets);
      } finally {
        activeMerges--;
      }
    });
    try {
      const { origin } = hub.server.url;
      const { fingerprint } = hub;
      machineFile(
        w,
        [account(w, "a", "a@example.com")],
        {
          hub: { url: origin, fingerprint },
          repositories: [{ path: w.repo, stages: TICK_STAGES }],
        },
        TICK_STAGES,
      );
      holdHubCredentials(w, origin, fingerprint);
      const tick = await w.dispatch([
        "--followup-since",
        isoFromMs(now - 2 * hour),
        "--json",
      ]);
      expectSpawnExit(tick, 0);
      const receipt = JSON.parse(tick.stdout) as TickReceipt;
      const mergeReads = hub.reads.filter((_, index) => hub.copyOnly[index]);
      expect(peakMerges).toBeLessThanOrEqual(8);
      expect(overlapped).toBe(true);
      expect(mergeReads.length).toBeGreaterThan(
        mergeCount / MERGE_READ_TARGETS,
      );
      expect(new Set(mergeReads.flat().map((target) => target.pull))).toEqual(
        new Set(merges.map(({ number }) => number)),
      );
      expect(receipt.hub).toBeUndefined();
      expect(receipt.repos[0]?.hubNotServed ?? []).toEqual([]);
    } finally {
      await hub.server.stop(true);
      w.close();
    }
  }, 120_000);
});
