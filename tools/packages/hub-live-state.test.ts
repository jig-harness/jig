// Scope: live state as one claim over a whole Hub: with no host reporting, a
// lost delivery still reaches the viewers who may see it, once, and after a
// narrowed grant every number a viewer reads agrees with the rows the grant
// still covers.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type {
  ViewerBatchReply,
  ViewerSnapshotReply,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  HEALTH_TOTALS_PATH,
  type HealthTotalsReply,
} from "../../packages/protocol/src/health-totals.ts";
import { pullTarget } from "../../packages/hub/src/intake/targets.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHost,
  signedBy,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { openReads, pullAnswer, pullsAnswer } from "./hub-read-fixture.ts";
import { asAlice, ask, frame, HOUR, terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  HIDDEN,
  ISSUE,
  keepPull,
  openWork,
  PULL,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";

const asBob = {
  "x-jig-front-secret": FRONT_SECRET,
  "x-jig-viewer": "bob@example.com",
};
const BOB = "front:bob@example.com";
const FORGE_ROWS = repoPartition(FORGE, WIDGETS.repositoryId);
const LOST = `pull:${FORGE}:1001:8`;

type Headers = Record<string, string>;

async function snapshot(hub: TestHub, headers: Headers) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/snapshot",
    headers,
    frame("viewer.snapshot", { views: ["work", "merge", "health"] }),
  );
  expect(reply.status).toBe(200);
  return reply.payload as unknown as ViewerSnapshotReply["payload"];
}

async function changes(hub: TestHub, headers: Headers, cursor: string) {
  const reply = await ask(
    hub,
    "feed",
    "/feed/changes",
    headers,
    frame("viewer.changes", { cursor }),
  );
  expect(reply.status).toBe(200);
  return reply.payload as unknown as ViewerBatchReply["payload"];
}

const ids = (rows: readonly { workId: string }[]) =>
  rows.map(({ workId }) => workId).sort();

function query<Row>(hub: TestHub, statement: string, ...values: string[]) {
  using db = new Database(hub.config.databasePath, { readonly: true });
  return db.query<Row, string[]>(statement).all(...values);
}

/** What the Hub wrote about the lost pull request, and whether it is done. */
const recorded = (hub: TestHub) => ({
  events: query<{ family: string }>(
    hub,
    "SELECT family FROM event_record WHERE p=? AND entity=? ORDER BY family",
    FORGE_ROWS,
    pullTarget(8),
  ).map(({ family }) => family),
  obligations: query<{ applied: number }>(
    hub,
    "SELECT applied_ms IS NOT NULL AS applied FROM invalidation WHERE p=? AND target=?",
    FORGE_ROWS,
    pullTarget(8),
  ),
});

test("with every host stopped, a scan repairs a lost delivery once and only for its viewers", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  await hub.admin.allowViewer({
    ...terms,
    viewer: BOB,
    capabilities: ["work.read"],
    repositories: [SECRETS.repoId],
  });
  const enrolled = await openHost(scratch, hub).join();
  const status = signedBy(
    enrolled,
    hub.pin,
    scratch.clock,
    "/v1/status",
    frame("host.status", {
      hostSampleSeq: 1,
      sampledAtMs: scratch.clock.now(),
      totalSlots: 4,
      availableSlots: 4,
      activeAttempts: 0,
      degraded: false,
    }),
  );
  expect((await status()).status).toBe(200);
  expect((await snapshot(hub, asAlice)).health.activeHosts).toBe(1);

  // The only host falls silent. The inventory does not go with it.
  scratch.advance(HOUR);
  const alice = await snapshot(hub, asAlice);
  const bob = await snapshot(hub, asBob);
  expect(alice.health.activeHosts).toBe(0);
  expect(ids(alice.rows)).toEqual([ISSUE, PULL]);
  expect(ids(bob.rows)).toEqual([HIDDEN]);

  // Pull request 8 was opened, and its delivery never arrived.
  using reads = await openReads({
    storage: hub.hub,
    nowMs: scratch.clock.now,
    forgeId: FORGE,
  });
  for (const listing of ["JigPulls", "JigOpenPulls"])
    reads.answer(listing, () => pullsAnswer([7, 8]));
  reads.answer("JigPull", ({ variables }) =>
    pullAnswer({ number: variables.number }),
  );
  const scan = () =>
    reads.scanner.scan({
      partition: FORGE_ROWS,
      scope: { kind: "pulls" },
      readOpen: true,
    });
  expect(recorded(hub)).toEqual({ events: [], obligations: [] });
  expect(await scan()).toMatchObject({ kind: "completed", deleted: [] });
  expect(recorded(hub)).toEqual({
    events: ["trusted-confirmation"],
    obligations: [{ applied: 1 }],
  });
  const seen = await changes(hub, asAlice, alice.cursor);
  expect(ids(seen.updates)).toContain(LOST);

  // The next scan reads the open item again. It stays one row, leaves nothing
  // to apply, and still tells nobody else.
  scratch.advance(HOUR);
  expect(await scan()).toMatchObject({ kind: "completed", deleted: [] });
  expect(recorded(hub).obligations).not.toContainEqual({ applied: 0 });
  expect(ids((await snapshot(hub, asAlice)).rows)).toEqual([ISSUE, PULL, LOST]);
  expect(await changes(hub, asBob, bob.cursor)).toMatchObject({
    updates: [],
    removals: [],
  });
  expect(ids((await snapshot(hub, asBob)).rows)).toEqual([HIDDEN]);
});

/** Items of these repositories in one state, counted from the stored rows and
 * by none of the Hub's own readers. */
function stored(
  hub: TestHub,
  state: "open" | "merged",
  repositories: readonly (typeof WIDGETS)[],
) {
  const rows = query<{ kind: string; p: string; item: string }>(
    hub,
    "SELECT source_kind AS kind,p,item FROM source_item WHERE source_state=?",
    state,
  );
  return rows.filter(({ kind, p, item }) =>
    repositories.some(({ repositoryId }) =>
      kind === "pull"
        ? p === repoPartition(FORGE, repositoryId)
        : JSON.parse(item)[0] === repositoryId,
    ),
  ).length;
}

/** What Alice reads after a connect: rows, their total and the merges. */
async function read(hub: TestHub) {
  const { rows, page, cursor } = await snapshot(hub, asAlice);
  const reply = await ask(
    hub,
    "feed",
    HEALTH_TOTALS_PATH,
    asAlice,
    frame("health.totals", { days: 7 }),
  );
  expect(reply.status).toBe(200);
  const { covers, series } =
    reply.payload as unknown as HealthTotalsReply["payload"];
  return {
    cursor,
    told: {
      rows: ids(rows),
      total: page.totalEstimate,
      covers,
      merges: series[6]?.merges,
    },
  };
}

test("after a narrowed grant and a reconnect, rows, totals and merges agree with the stored rows", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const allow = (...repositories: string[]) =>
    hub.admin.allowViewer({
      ...terms,
      capabilities: ["work.read", "health.read"],
      repositories,
    });
  const now = scratch.clock.now();
  const merged = (prNumber: number, repository: typeof WIDGETS) =>
    keepPull(hub, now, undefined, {
      repository,
      facts: {
        prNumber,
        state: "merged",
        landed: {
          eventId: "merge",
          revision: 1,
          occurredAtMs: now,
          beforeSha: "b".repeat(40),
          afterSha: "e".repeat(40),
        },
      },
    });
  // A different number in each repository, so no count can stand for another.
  await merged(20, WIDGETS);
  await merged(21, SECRETS);
  await merged(22, SECRETS);
  await keepPull(hub, now, undefined, {
    repository: SECRETS,
    facts: { prNumber: 23 },
  });
  const agreed = (rows: string[], repositories: (typeof WIDGETS)[]) => {
    const count = stored(hub, "merged", repositories);
    expect(stored(hub, "open", repositories)).toBe(rows.length);
    return {
      rows,
      total: rows.length,
      covers: repositories.map(({ repoId }) => repoId).sort(),
      merges: { kind: "measured" as const, total: count, count, missing: 0 },
    };
  };

  await allow(WIDGETS.repoId, SECRETS.repoId);
  const wide = await read(hub);
  const secretPull = `pull:${FORGE}:1002:23`;
  expect({ ...wide.told, covers: wide.told.covers.toSorted() }).toEqual(
    agreed([ISSUE, HIDDEN, PULL, secretPull], [WIDGETS, SECRETS]),
  );
  expect(stored(hub, "merged", [WIDGETS, SECRETS])).toBe(3);

  await allow(WIDGETS.repoId);
  expect(await changes(hub, asAlice, wide.cursor)).toMatchObject({
    cursor: null,
    reset: true,
    updates: [],
    scopeInvalidation: { reason: "grant-narrowed" },
  });
  const narrow = await read(hub);
  expect(narrow.told).toEqual(agreed([ISSUE, PULL], [WIDGETS]));
  expect(stored(hub, "merged", [WIDGETS])).toBe(1);
  expect(await changes(hub, asAlice, narrow.cursor)).toMatchObject({
    updates: [],
    removals: [],
  });
});
