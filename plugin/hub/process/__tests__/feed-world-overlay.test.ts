/**
 * Integration tests for live hub world-state projection into `/feed`
 * `snapshot` and `changes` (with `ChangeWaitPort` wakeups and `feed.grants`
 * enforcement) ([issue #3343](https://github.com/jig-harness/jig/issues/3343)).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { isoFromMs } from "../../../shared/time.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { signalingStorage } from "../../core/change-wait.ts";
import {
  type FeedHostInfo,
  foldHubSnapshot,
  type HostRepoProjection,
} from "../../core/feed-fold.ts";
import { feedRoute } from "../../core/feed-routes.ts";
import type { HealthReport } from "../../core/health.ts";
import { writeReport } from "../../core/host-operations.ts";
import {
  DIRECTORY_PARTITION,
  hostPartition,
  repositoryPartition,
} from "../../core/partitions.ts";
import { runUnit } from "../../core/unit.ts";
import { linearWrite, pullWrite } from "../../core/world-facts.ts";
import { writeWorld } from "../../core/world-operations.ts";
import { createStorage } from "../../storage/storage.ts";
import { DATABASE_FILE } from "../backup.ts";
import { processChanges } from "../changes.ts";
import { openHubSqlite } from "../sqlite.ts";
import {
  cleanupFeedFixtures,
  enrollHost,
  makeTempDir,
  sampleHealth,
  trackDb,
} from "./feed-fixtures.ts";

afterEach(cleanupFeedFixtures);

const T0 = 1_800_000_000_000;
const HEAD_A = "a".repeat(40);
const LINEAR_ID = "01234567-89ab-cdef-0123-456789abcdef";

function readyLineBody(repo: string, pr: number, linearKey?: string) {
  return {
    runId: "run-1",
    startedAt: isoFromMs(T0 - 4_000),
    finishedAt: isoFromMs(T0),
    plugin: "0.437.0",
    exitStatus: 0,
    repo: {
      slug: repo,
      path: `/repos/${repo}`,
      stages: ["drive", "pickup"],
      refused: null,
      failedReads: [],
      notes: [],
      readAt: isoFromMs(T0),
    },
    sessions: [],
    needs: [],
    queue: linearKey
      ? [
          {
            source: "assigned",
            group: "starts",
            stage: "pickup",
            repo,
            target: linearKey,
            pr: null,
            item: linearKey,
            url: `https://linear.app/acme/issue/${linearKey}`,
            title: "Original Linear task",
            why: "assigned",
            stale: false,
            assignedBy: "alice",
            hold: null,
            launch: null,
          },
        ]
      : [],
    ready: [
      {
        repo,
        pr,
        url: `https://github.com/${repo}/pull/${pr}`,
        title: `Ready PR #${pr}`,
        head: HEAD_A,
        place: "ready",
        route: "drive",
        held: false,
        lane: "merge-now",
        says: "converged, witnessed and mergeable at the verified head",
        act: "merge",
        waitingFor: null,
        command: `gh pr merge ${pr} --repo ${repo} --match-head-commit ${HEAD_A} --squash`,
        withheld: null,
        requested: [],
        failing: [],
        failingOmitted: 0,
        conditions: [
          { name: "converged", met: true, fact: "converged" },
          { name: "mergeable", met: true, fact: "mergeable MERGEABLE" },
        ],
        unblocks: [],
        since: isoFromMs(T0 - 60_000),
      },
    ],
    carried: [],
    parks: [],
    settled: [],
    answeredHolds: [],
    work: [
      {
        repo,
        pr,
        item: null,
        observedAt: isoFromMs(T0),
        priority: null,
        head: HEAD_A,
        areas: null,
        diff: null,
        rounds: [],
        roundsOmitted: 0,
        intervals: [],
        intervalsOmitted: false,
        gaps: [],
      },
    ],
  };
}

describe("hub /feed live world-state overlay and change-driven wake", () => {
  test("overlays webhook-applied PR merges and Linear updates into /feed snapshot, enforces feed.grants, and wakes /feed changes immediately", async () => {
    const dir = makeTempDir("jig-feed-world-");
    const opened = openHubSqlite(join(dir, DATABASE_FILE));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    trackDb(opened.value);

    let now = T0;
    const baseChanges = processChanges({ clock: { now: () => now } });
    let onWaitEntered: (() => void) | null = null;
    const waitEntered = new Promise<void>((resolve) => {
      onWaitEntered = resolve;
    });
    const changes = {
      moved: baseChanges.moved,
      wait: (
        context: Parameters<typeof baseChanges.wait>[0],
        partitions: Parameters<typeof baseChanges.wait>[1],
        untilAt: Parameters<typeof baseChanges.wait>[2],
      ) => {
        onWaitEntered?.();
        return baseChanges.wait(context, partitions, untilAt);
      },
    };
    const rawStorage = createStorage(opened.value.db, opened.value);
    const storage = signalingStorage(rawStorage, changes);
    const ports = {
      ...fakePorts(),
      storage,
      changes,
      clock: { now: () => now },
    };

    const hostId = "77777777777777777777777777777777";
    await enrollHost(
      rawStorage,
      hostId,
      "alpha-host",
      ["acme/alpha", "acme/secret"],
      now,
    );

    await runUnit(ports, { name: "seed:line", timeoutMs: 5_000 }, (ctx) =>
      storage.run(ctx, hostPartition(hostId), writeReport, {
        incarnation: "inc-1",
        now,
        records: [
          {
            repository: "acme/alpha",
            kind: "line",
            key: "latest",
            generation: 0,
            revision: 1,
            body: readyLineBody("acme/alpha", 11, "ENG-42"),
          },
          {
            repository: "acme/secret",
            kind: "line",
            key: "latest",
            generation: 0,
            revision: 2,
            body: readyLineBody("acme/secret", 99),
          },
        ],
      }),
    );

    const handler = feedRoute({
      ports,
      grants: [
        { viewer: "alice@example.com", repositories: "all" },
        { viewer: "bob@example.com", repositories: ["acme/alpha"] },
      ],
      version: "0.437.0",
      health: () => sampleHealth(now, [hostId]),
    });

    const callFeed = async (
      viewer: string,
      op: string,
      params: Record<string, unknown> = {},
      timeoutMs = 5_000,
    ) => {
      const res = await runUnit(
        ports,
        { name: `feed:${op}`, timeoutMs },
        (ctx) =>
          handler(ctx, {
            method: "POST",
            path: "/feed",
            query: {},
            credential: null,
            signatureHeaders: {},
            viewer,
            body: new TextEncoder().encode(JSON.stringify({ op, params })),
            receivedAt: now,
          }),
      );
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.failure.reason);
      return JSON.parse(res.value.body) as {
        ok: true;
        value: {
          cursor: string;
          hosts: FeedHostInfo[];
          projections: HostRepoProjection[];
          records: Array<{ kind: string; repository: string; body: unknown }>;
          health: HealthReport;
        };
      };
    };

    // 1. Before any webhook, both PR #11 and PR #99 appear in Merge tab (`ready`).
    const beforeAlice = await callFeed("alice@example.com", "snapshot");
    const beforeBob = await callFeed("bob@example.com", "snapshot");
    expect(
      beforeAlice.value.projections.flatMap((p) => p.line?.ready ?? []).length,
    ).toBe(2);
    expect(
      beforeBob.value.projections.flatMap((p) => p.line?.ready ?? []).length,
    ).toBe(1);

    // 2. Start a long-poll `changes` call as Bob waiting on `acme/alpha` before applying the webhook.
    now = T0 + 10_000;
    const waitingBob = callFeed(
      "bob@example.com",
      "changes",
      { since: beforeBob.value.cursor, waitMs: 5_000 },
      10_000,
    );
    await waitEntered;

    // 3. Apply a webhook to `acme/secret` PR #99 (merged) first: Bob must NOT receive `acme/secret`.
    const secretMerge = pullWrite("pull:99", {
      number: 99,
      title: "Secret PR",
      state: "closed",
      merged: true,
      merged_at: isoFromMs(now),
      updated_at: isoFromMs(now),
      html_url: "https://github.com/acme/secret/pull/99",
      head: { sha: HEAD_A },
      labels: [],
    });
    expect(secretMerge).not.toBeNull();
    if (secretMerge === null) return;
    await runUnit(ports, { name: "world:secret", timeoutMs: 5_000 }, (ctx) =>
      storage.run(ctx, repositoryPartition("acme/secret"), writeWorld, {
        writes: [secretMerge],
        now,
        read: null,
        applied: [],
      }),
    );

    // 4. Apply a webhook merging `acme/alpha` PR #11 and updating Linear ENG-42 (no dispatcher tick!).
    const alphaMerge = pullWrite("pull:11", {
      number: 11,
      title: "Ready PR #11",
      state: "closed",
      merged: true,
      merged_at: isoFromMs(now + 1_000),
      updated_at: isoFromMs(now + 1_000),
      html_url: "https://github.com/acme/alpha/pull/11",
      head: { sha: HEAD_A },
      labels: [],
    });
    const linearUpdate = linearWrite(
      `linear:${LINEAR_ID}`,
      {
        id: LINEAR_ID,
        identifier: "ENG-42",
        title: "Moved Linear task",
        updatedAt: isoFromMs(now + 1_000),
        state: { id: "st-2", name: "In Progress", type: "started" },
        assignee: { id: "u-2", displayName: "Dana" },
        team: { key: "ENG" },
      },
      ["ENG"],
    );
    expect(alphaMerge).not.toBeNull();
    expect(linearUpdate).not.toBeNull();
    if (alphaMerge === null || linearUpdate === null) return;

    await runUnit(ports, { name: "world:alpha", timeoutMs: 5_000 }, (ctx) =>
      storage.run(ctx, repositoryPartition("acme/alpha"), writeWorld, {
        writes: [alphaMerge],
        now: now + 1_000,
        read: null,
        applied: [],
      }),
    );
    await runUnit(ports, { name: "world:linear", timeoutMs: 5_000 }, (ctx) =>
      storage.run(ctx, DIRECTORY_PARTITION, writeWorld, {
        writes: [linearUpdate],
        now: now + 1_000,
        read: null,
        applied: [],
      }),
    );

    // Bob's waiting `changes` call wakes immediately with the overlaid projection (PR #11 gone!).
    const wokeBob = await waitingBob;
    expect(wokeBob.value.projections.map((p) => p.repository)).toEqual([
      "acme/alpha",
    ]);
    expect(wokeBob.value.projections[0]?.line?.ready).toEqual([]);
    expect(JSON.stringify(wokeBob)).not.toContain("acme/secret");

    // Fresh snapshot for Bob and Alice shows merged PRs removed and Linear state overlaid.
    const afterBob = await callFeed("bob@example.com", "snapshot");
    expect(afterBob.value.projections).toHaveLength(1);
    expect(afterBob.value.projections[0]?.line?.ready).toEqual([]);
    expect(afterBob.value.projections[0]?.line?.queue[0]).toMatchObject({
      title: "Moved Linear task",
      world: {
        observedAt: isoFromMs(now + 1_000),
        state: "In Progress",
        stateType: "started",
        assignees: ["Dana"],
      },
    });
    expect(JSON.stringify(afterBob)).not.toContain("acme/secret");

    const afterAlice = await callFeed("alice@example.com", "snapshot");
    const folded = foldHubSnapshot({
      hosts: afterAlice.value.hosts,
      projections: afterAlice.value.projections,
      health: afterAlice.value.health,
      nowMs: now + 1_000,
    });
    expect(folded?.ready).toEqual([]);
    expect(folded?.worldObservedAt).toBe(isoFromMs(now + 1_000));
    expect((folded?.settled ?? []).map((s) => s.targets[0]).sort()).toEqual([
      "PR #11",
      "PR #99",
    ]);

    // Unrelated PR webhook on acme/alpha (PR #999 not on the line) produces zero changed projections.
    const unrelatedPr = pullWrite("pull:999", {
      number: 999,
      state: "closed",
      merged: true,
      merged_at: isoFromMs(now + 2_000),
      updated_at: isoFromMs(now + 2_000),
      title: "Unrelated PR",
      html_url: "https://github.com/acme/alpha/pull/999",
      head: { sha: "deadbeef9999" },
      draft: false,
      labels: [],
      assignees: [],
    });
    expect(unrelatedPr).not.toBeNull();
    if (unrelatedPr !== null) {
      await runUnit(
        ports,
        { name: "world:unrelated", timeoutMs: 5_000 },
        (ctx) =>
          storage.run(ctx, repositoryPartition("acme/alpha"), writeWorld, {
            writes: [unrelatedPr],
            now: now + 2_000,
            read: null,
            applied: [],
          }),
      );
      const afterUnrelated = await callFeed("bob@example.com", "changes", {
        since: afterBob.value.cursor,
        waitMs: 0,
      });
      expect(afterUnrelated.value.projections).toEqual([]);
      expect(afterUnrelated.value.records).toEqual([]);
    }
  });
});
