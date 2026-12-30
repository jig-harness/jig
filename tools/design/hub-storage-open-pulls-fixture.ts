// Scope: open pull requests that the Hub looks after, and reads of them that
// find what a test says.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { createInboxItems } from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import type {
  PullCheck,
  PullReadinessFacts,
} from "../../packages/hub/src/core/pull-readiness.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { inspectChangedWork } from "../../packages/hub/src/push/events.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { accepted } from "./hub-storage-fixture.ts";
import {
  approvedBy,
  pull,
  pullRead,
  readCommit,
  sha,
} from "./hub-storage-read-fixture.ts";
import { open, type recoveryFixture } from "./hub-storage-recovery-fixture.ts";

export const MINUTE = 60_000;
export const POLICY = {
  revision: null,
  requiredChecks: [],
  reviewerApp: null,
  reviewerPattern: null,
  reviewWitness: null,
  holdLabels: [],
};
export const REPO = "owner/repository";

export const run = (
  name: string,
  status: PullCheck["status"] = "failed",
  id = `${name}-1`,
): PullCheck => ({
  id,
  kind: "CheckRun",
  name,
  app: "github-actions",
  required: true,
  status,
  startedAtMs: 1,
  reviewSkipped: false,
});

/** What a read of a pull request finds. */
export interface Found {
  readonly checks?: readonly PullCheck[];
  /** The checks that fail on the base branch. */
  readonly red?: readonly string[];
  readonly head?: string;
  readonly base?: string;
  /** Null when the read doesn't name it. */
  readonly state?: "open" | "closed" | null;
  readonly points?: PullReadinessFacts["points"];
  readonly mergeable?: PullReadinessFacts["mergeable"];
  readonly policy?: Partial<PullReadinessFacts["policy"]>;
  /** How long the read took before the Hub took its answer. */
  readonly tookMs?: number;
  readonly coverage?: "partial";
}

/** The same read from a forge that names no state of the pull. */
function withoutState(read: ReturnType<typeof pullRead>) {
  const { state: _state, ...observation } = read.observation;
  return { ...read, observation };
}

export async function openPulls(f: ReturnType<typeof recoveryFixture>) {
  let nowMs = MINUTE;
  const now = () => nowMs;
  let hub: RecoveredHubStorage = await open(f, { now });
  const known = new Set<number>();
  const workId = (number: number) => `pull:forge:repository:${number}`;
  const work = (number = 7) => hub.workItem(workId(number), ["repository"]);
  return {
    /** The Hub, which another start replaces. */
    hub: () => hub,
    work,
    now,
    async read(number = 7, found: Found = {}) {
      const { checks = [run("gates")], red = ["gates"], points = [] } = found;
      const read = pullRead({
        prNumber: number,
        observedAtMs: nowMs - (found.tookMs ?? 0),
        headSha: found.head ?? sha("a"),
        baseSha: found.base ?? sha("b"),
        state: found.state ?? "open",
        isDraft: false,
        pullLabels: [],
        approvalEvidence: approvedBy([]),
      });
      const target = {
        partition: pull.partition,
        target: `["pull",${number}]`,
      };
      expect(
        await hub.recordTrustedRead(
          readCommit(
            hub.captureSourceTarget(target),
            [found.state === null ? withoutState(read) : read],
            {
              ...(found.coverage ? { coverage: found.coverage } : {}),
              pullReadiness: {
                headBranch: {
                  name: `change-${number}`,
                  repositoryId: "repository",
                },
                points,
                policy: { ...POLICY, ...found.policy },
                checks,
                baseChecks: ["gates", "types"].map((name) => ({
                  kind: "CheckRun",
                  name,
                  app: "github-actions",
                  startedAtMs: 1,
                  status: red.includes(name) ? "failed" : "passed",
                })),
                mergeable: found.mergeable ?? "MERGEABLE",
                mergeState: "BLOCKED",
                threadsComplete: true,
                reviewedHead: false,
                earlierLine: {},
              },
            },
          ),
        ),
      ).toEqual(accepted);
      if (known.has(number)) return;
      known.add(number);
      expect(
        await hub.takeOverPull({
          forgeId: "forge",
          repositoryId: "repository",
          number,
          repo: REPO,
          baseBranch: "main",
          defaultBranch: "main",
          actor: "owner",
        }),
      ).toMatchObject({ ok: true });
      // The Hub looks after it only now, so its next read begins the wait.
      await this.read(number, found);
    },
    pass(minutes: number) {
      nowMs += minutes * MINUTE;
    },
    cards: () =>
      createInboxItems({
        storage: hub,
        repositories: [{ repositoryId: "repository", repoId: REPO }],
      }).items(
        {
          repositories: [REPO],
          visibleHostIds: [],
          fleetScope: "all",
        } as unknown as ViewerAccess,
        ["repository"],
        nowMs,
      ).items,
    pushKeys(number: number) {
      const item = work(number);
      assert(item, "no work");
      return inspectChangedWork({
        work: item,
        repoId: REPO,
        serial: 1,
        nowMs,
        escalatedReservations: [],
      }).events.map(({ dedupKey }) => dedupKey);
    },
    /** Whether a page that was current until now learns of the pull request. */
    async wakes(minutes: number) {
      const place = hub.feedPosition(nowMs);
      expect(hub.dashboardDeadline(nowMs)).toBeLessThanOrEqual(
        nowMs + minutes * MINUTE,
      );
      nowMs += minutes * MINUTE;
      return hub.feedChanges(place, nowMs, ["repository"])?.work.has(workId(7));
    },
    async reopen(reason: "reconcile" | "restore") {
      hub[Symbol.dispose]();
      const fence = await f.anchor.readCoordinator("sample");
      assert(fence.ok, "no fence");
      hub = await open(f, { now, reason, expectedFence: fence.value });
    },
    [Symbol.dispose]: () => hub[Symbol.dispose](),
  };
}
