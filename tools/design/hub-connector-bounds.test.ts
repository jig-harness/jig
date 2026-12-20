/** Retained approval pages stay bounded per reporting credential. */
import { strict as assert } from "node:assert";
import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { type SQL, sql } from "drizzle-orm/sql";
import type {
  ApprovalReviewEvent,
  ForgeObservation,
} from "../../packages/protocol/src/contract/entry.ts";
import { approvalHistorySnapshotDigest } from "./hub-approval-evidence.ts";
import { submit } from "./hub-connector-fixture.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { canonicalJson } from "../../packages/hub/src/storage/records.ts";
import { comparePriorObservation } from "../../packages/hub/src/storage/source.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const MEBIBYTE = 1024 * 1024;
const DAY_MS = 86_400_000;
const NOW_MS = 2 * DAY_MS;

const approval: ApprovalReviewEvent = {
  eventId: "submit",
  reviewId: "review",
  actorId: "reader",
  actorKind: "human",
  reviewerId: "reader",
  reviewerKind: "human",
  action: "approved",
  revision: 1,
  occurredAtMs: 10,
  reviewedHeadSha: "a".repeat(40),
};
const dismissal: ApprovalReviewEvent = {
  ...approval,
  eventId: "withdraw",
  action: "dismissed",
  actorId: "maintainer",
  occurredAtMs: 12,
};

type Events = ApprovalReviewEvent[];
interface Page {
  readonly digest: string;
  readonly page: number;
  readonly totalPages: number;
}

function report(
  sourceRevision: number,
  events: Events,
  page?: Page,
  overrides: Partial<ForgeObservation> = {},
): ForgeObservation {
  return {
    sourceInstanceId: "forge",
    repo: "group/project",
    prNumber: 1,
    sourceRevision,
    observedAtMs: NOW_MS,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    mergeableState: "clean",
    unresolvedThreadCount: 0,
    approvalEvidence: {
      baseRef: "main",
      coverage: "partial",
      forgeDecision: "review-required",
      events,
      ...(page && {
        historySnapshot: {
          snapshotDigest: page.digest,
          page: page.page,
          totalPages: page.totalPages,
          complete: page.page === page.totalPages - 1,
        },
      }),
    },
    ...overrides,
  };
}

function digestOf(prNumber: number, pages: Events[]): string {
  const digest = approvalHistorySnapshotDigest(
    { forgeId: "forge", repoId: "repository", pullId: String(prNumber) },
    pages.map((events) => ({ ...report(1, events).approvalEvidence })),
  );
  if (!digest) throw new TypeError("no digest");
  return digest;
}

/** The digest of the two-page history of pull `prNumber`. */
const historyDigest = (prNumber = 1) =>
  digestOf(prNumber, [[approval], [dismissal]]);

const fakeDigest = (n: number) => `sha256:${String(n).padStart(64, "0")}`;

function historyPages(
  revision: number,
  overrides: Partial<ForgeObservation> = {},
): [ForgeObservation, ForgeObservation] {
  const digest = historyDigest(overrides.prNumber);
  return [
    report(revision, [approval], { digest, page: 0, totalPages: 2 }, overrides),
    report(
      revision + 1,
      [dismissal],
      { digest, page: 1, totalPages: 2 },
      overrides,
    ),
  ];
}

const wide = (text: string) => text.padEnd(128, "x");

/** A full page of valid events, about 45 KiB of evidence. */
const fullPage: Events = Array.from({ length: 64 }, (_, n) => ({
  ...approval,
  eventId: wide(`event-${n}`),
  reviewId: wide(`review-${n}`),
  actorId: wide("reader"),
  reviewerId: wide("reader"),
}));

async function withStore(
  run: (hub: {
    save: (
      observations: ForgeObservation[],
      credentialId?: string,
      recordedAtMs?: number,
    ) => ReturnType<typeof submit>;
    retained: () => { pages: number; bytes: number };
    events: () => unknown[][];
    /** The bytes the last batch added to the recovery log. */
    logged: () => number;
  }) => Promise<void>,
  /** Change the database before the Hub opens it. */
  seed?: (db: Database) => void,
) {
  using f = recoveryFixture();
  seed?.(f.db);
  let now = NOW_MS;
  let logged = 0;
  const log: HostedRecoveryLog = {
    ...f.anchor,
    append(entry) {
      logged = entry.payload.byteLength;
      return f.anchor.append(entry);
    },
  };
  using store = await open(f, { log, now: () => now });
  await run({
    save: (observations, credentialId = "reader", recordedAtMs = NOW_MS) => {
      now = recordedAtMs;
      return submit(
        store,
        observations.map((observation) => ({
          kind: "forge",
          repositoryId: "repository",
          trust: "connector",
          coverage: "partial",
          observation,
        })),
        credentialId,
      );
    },
    retained: () => {
      const row = f.db
        .query<{ pages: number; bytes: number }, []>(
          "SELECT COUNT(*) AS pages,COALESCE(SUM(octet_length(body)),0) AS bytes FROM event_record WHERE family='connector-slice'",
        )
        .get();
      if (!row) throw new TypeError("no count");
      return row;
    },
    events: () =>
      f.db
        .query(
          "SELECT occurred_ms FROM event_record WHERE family='connector-approval' ORDER BY occurred_ms",
        )
        .values(),
    logged: () => logged,
  });
}

test("one credential's incomplete snapshots of a pull stop growing in rows and bytes", async () => {
  await withStore(async ({ save, retained, events }) => {
    // A later report without pages makes every snapshot below stale.
    expect(await save([report(100, [])])).toMatchObject({ ok: true });
    let digest = 0;
    const send = (count: number, body: Events) => {
      const recordedAtMs = NOW_MS + digest;
      return save(
        Array.from({ length: count }, () =>
          report(1, body, {
            digest: fakeDigest(++digest),
            page: 0,
            totalPages: 2,
          }),
        ),
        "reader",
        recordedAtMs,
      );
    };
    for (let batch = 0; batch < 24; batch++)
      expect(await send(50, [])).toMatchObject({
        ok: true,
        payload: { acceptedCount: 0, ignoredStaleCount: 50 },
      });
    expect(retained().pages).toBe(1024);

    for (let batch = 0; batch < 12; batch++)
      expect(await send(20, fullPage)).toMatchObject({ ok: true });
    const full = retained();
    expect(full.bytes).toBeGreaterThan(7 * MEBIBYTE);
    expect(full.bytes).toBeLessThanOrEqual(8 * MEBIBYTE);
    for (let batch = 0; batch < 4; batch++)
      expect(await send(20, fullPage)).toMatchObject({ ok: true });
    expect(retained().pages).toBeLessThanOrEqual(1024);
    expect(retained().bytes).toBeLessThanOrEqual(8 * MEBIBYTE);

    // Another credential still completes a history of the same pull.
    for (const page of historyPages(200))
      expect(await save([page], "other")).toMatchObject({
        ok: true,
        payload: { acceptedCount: 1 },
      });
    expect(events()).toEqual([[10], [12]]);
  });
}, 60_000);

/** The first page of a two-page history of its own for each of many pulls. */
const firstPages = (firstPull: number, count: number, events: Events) =>
  Array.from({ length: count }, (_, n) => {
    const prNumber = firstPull + n;
    const page = { digest: fakeDigest(prNumber), page: 0, totalPages: 2 };
    return report(1, events, page, { prNumber });
  });

/** Retain each report's page as if the Hub had received it a minute ago. */
function retain(db: Database, credentialId: string, pages: ForgeObservation[]) {
  const insert = db.query(
    "INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body) VALUES (?,'connector-slice',?,1,?,?,?)",
  );
  db.transaction(() => {
    for (const [n, observation] of pages.entries()) {
      const { prNumber, sourceRevision, observedAtMs } = observation;
      const { approvalEvidence: evidence } = observation;
      assert(evidence?.historySnapshot);
      const { historySnapshot, baseRef, forgeDecision } = evidence;
      insert.run(
        repoPartition("forge", "repository"),
        canonicalJson([prNumber, historySnapshot.snapshotDigest, credentialId]),
        canonicalJson([
          historySnapshot.totalPages,
          { baseRef, forgeDecision, requirementsDigest: null },
        ]),
        NOW_MS - 60_000 + n,
        canonicalJson({ evidence, sourceRevision, observedAtMs }),
      );
    }
  })();
}

test.each([
  ["rows", [], 4_090],
  ["bytes", fullPage, 690],
] as const)(
  "one credential's pages across pulls stay within the partition bound in %s",
  async (unit, events, before) => {
    const seeded = firstPages(1_000, before, [...events]);
    await withStore(
      async (hub) => {
        const [first, last] = historyPages(1, { prNumber: 999 });
        expect(await hub.save([first], "other")).toMatchObject({ ok: true });
        const more = firstPages(10_000, 50, [...events]);
        expect(await hub.save(more, "reader", NOW_MS + 1)).toMatchObject({
          ok: true,
        });
        const { pages, bytes } = hub.retained();
        if (unit === "rows") {
          // The other credential's page is counted apart and was not displaced.
          expect(pages).toBe(4096 + 1);
        } else {
          expect(bytes).toBeGreaterThan(31 * MEBIBYTE);
          expect(bytes).toBeLessThanOrEqual(32 * MEBIBYTE + 1024);
        }
        expect(await hub.save([last], "other")).toMatchObject({ ok: true });
        expect(hub.events()).toEqual([[10], [12]]);
      },
      (db) => {
        retain(db, "reader", seeded);
      },
    );
  },
);

test("past the bound the least recently received snapshots are dropped", async () => {
  await withStore(async ({ save, retained, events }) => {
    const [first, last] = historyPages(2_000);
    expect(await save([first], "reader", NOW_MS + 5)).toMatchObject({
      ok: true,
    });
    for (let batch = 0; batch < 30; batch++)
      expect(
        await save(
          Array.from({ length: 50 }, (_, n) =>
            report(1, [], {
              digest: fakeDigest(batch * 50 + n + 1),
              page: 0,
              totalPages: 2,
            }),
          ),
        ),
      ).toMatchObject({ ok: true });
    expect(retained().pages).toBe(1024);
    expect(await save([last])).toMatchObject({ ok: true });
    expect(events()).toEqual([[10], [12]]);
  });
}, 60_000);

test.each([
  ["head", { headSha: "c".repeat(40) }],
  ["base", { baseSha: "d".repeat(40) }],
] as const)(
  "an unchanged paged history is accepted at a new %s commit",
  async (_name, moved) => {
    await withStore(async ({ save, retained, events }) => {
      for (const page of historyPages(11))
        expect(await save([page])).toMatchObject({ ok: true });
      expect(events()).toEqual([[10], [12]]);
      for (const page of historyPages(13, moved))
        expect(await save([page])).toMatchObject({
          ok: true,
          payload: { acceptedCount: 1, ignoredStaleCount: 0 },
        });
      expect(events()).toEqual([[10], [12]]);
      expect(retained().pages).toBe(0);
    });
  },
);

test("a push between two pages of one history does not block it", async () => {
  await withStore(async ({ save, retained, events }) => {
    const [first] = historyPages(11);
    const moved = historyPages(12, { headSha: "c".repeat(40) });
    for (const page of [first, ...moved])
      expect(await save([page])).toMatchObject({ ok: true });
    expect(events()).toEqual([[10], [12]]);
    expect(retained().pages).toBe(0);
  });
});

test("a credential cannot spoil the pages another credential reports", async () => {
  await withStore(async ({ save, events }) => {
    const [first, last] = historyPages(11);
    const spoiled = report(
      1,
      [{ ...approval, actorId: "other", reviewerId: "other" }],
      { digest: historyDigest(), page: 0, totalPages: 2 },
    );
    expect(await save([report(5, [])])).toMatchObject({ ok: true });
    expect(await save([spoiled], "other")).toMatchObject({ ok: true });
    expect(await save([first])).toMatchObject({ ok: true });
    expect(await save([last])).toMatchObject({ ok: true });
    expect(events()).toEqual([[10], [12]]);
  });
});

test("a newer report of another history releases the superseded pages", async () => {
  await withStore(async ({ save, retained, events }) => {
    const [first, last] = historyPages(11);
    expect(await save([first])).toMatchObject({ ok: true });
    const [other] = historyPages(11, { prNumber: 12 });
    expect(await save([other], "other")).toMatchObject({ ok: true });
    expect(retained().pages).toBe(2);
    expect(await save([report(20, [])], "other")).toMatchObject({ ok: true });
    // Pull 12 shares the decimal prefix of pull 1 and keeps its page.
    expect(retained().pages).toBe(1);

    // Both pages arrive after the report that superseded them.
    expect(await save([first, last])).toMatchObject({
      ok: true,
      payload: { ignoredStaleCount: 2 },
    });
    expect(events()).toEqual([]);
    expect(retained().pages).toBe(1);

    for (const page of historyPages(21))
      expect(await save([page])).toMatchObject({ ok: true });
    expect(events()).toEqual([[10], [12]]);
    expect(retained().pages).toBe(1);
  });
});

test("an abandoned page is released a day after the Hub received it", async () => {
  await withStore(async ({ save, retained }) => {
    const [first] = historyPages(11);
    expect(await save([first])).toMatchObject({ ok: true });
    const later = (recordedAtMs: number) =>
      save(
        [report(recordedAtMs, [], undefined, { prNumber: 2 })],
        "other",
        recordedAtMs,
      );
    expect(await later(NOW_MS + DAY_MS)).toMatchObject({ ok: true });
    expect(retained().pages).toBe(1);
    expect(await later(NOW_MS + DAY_MS + 1)).toMatchObject({ ok: true });
    expect(retained().pages).toBe(0);
  });
});

test("one batch releases a bounded part of many abandoned pages", async () => {
  await withStore(async ({ save, retained, events, logged }) => {
    // Every credential stays within its own bound of 32 MiB.
    for (const credentialId of ["first", "second"])
      for (let batch = 0; batch < 24; batch++)
        expect(
          await save(
            Array.from({ length: 20 }, (_, n) => {
              const prNumber = batch * 20 + n + 1_000;
              return report(
                1,
                fullPage,
                { digest: fakeDigest(prNumber), page: 0, totalPages: 2 },
                { prNumber },
              );
            }),
            credentialId,
          ),
        ).toMatchObject({ ok: true });
    const before = retained();
    expect(before.bytes).toBeGreaterThan(40 * MEBIBYTE);

    // The batches that clean up still record what they bring.
    const pages = historyPages(11);
    const left: number[] = [];
    for (let batch = 0; retained().pages > 0 && batch < 20; batch++) {
      const page = pages[batch] ?? report(100 + batch, []);
      expect(await save([page], "reader", NOW_MS + DAY_MS + 1)).toMatchObject({
        ok: true,
        payload: { acceptedCount: 1 },
      });
      expect(logged()).toBeLessThan(17 * MEBIBYTE);
      left.push(retained().pages);
    }
    expect(left.length).toBeGreaterThan(2);
    expect(left).toEqual(left.toSorted((a, b) => b - a));
    expect(left.at(-1)).toBe(0);
    expect(events()).toEqual([[10], [12]]);
  });
}, 60_000);

test("a batch leaves a complete history that it may not release in its place", async () => {
  await withStore(async ({ save, retained, events, logged }) => {
    // Each history fits the bound of its pull; a batch may release two.
    const histories = [1, 2, 3].map((prNumber) => {
      const pages = Array.from({ length: 120 }, (_, page) =>
        fullPage.map((event) => ({
          ...event,
          eventId: wide(`${event.eventId.slice(0, 9)}-${page}`),
          reviewId: wide(`${event.reviewId.slice(0, 9)}-${page}`),
        })),
      );
      const digest = digestOf(prNumber, pages);
      return pages.map((events, page) =>
        report(
          1 + page,
          events,
          { digest, page, totalPages: pages.length },
          { prNumber },
        ),
      );
    });
    for (const pages of histories)
      for (let start = 0; start < 119; start += 20)
        expect(
          await save(pages.slice(start, Math.min(start + 20, 119))),
        ).toMatchObject({ ok: true });
    const last = histories.flatMap((pages) => pages.slice(-1));
    expect(await save(last)).toMatchObject({
      ok: true,
      payload: { acceptedCount: 3 },
    });
    expect(logged()).toBeLessThan(48 * MEBIBYTE);
    const left = retained().pages;
    expect(left % 120).toBe(0);
    expect(left).toBeGreaterThan(0);
    expect(events().length).toBe((360 - left) * 64);

    // Its last page arriving again, read later, completes it.
    expect(
      await save(last.map((page) => ({ ...page, sourceRevision: 200 }))),
    ).toMatchObject({ ok: true });
    expect(events().length).toBe(360 * 64);
  });
}, 60_000);

test("a page delivered long after its observation is not abandoned", async () => {
  await withStore(async ({ save, events }) => {
    for (const page of historyPages(11))
      expect(await save([page], "reader", NOW_MS + 5 * DAY_MS)).toMatchObject({
        ok: true,
      });
    expect(events()).toEqual([[10], [12]]);
  });
});

test.each([
  ["page count", [[approval], [], [dismissal]]],
  ["content", [[approval, dismissal], []]],
])(
  "a leftover page refuses another split of its history for a day, by %s",
  async (_name, pages) => {
    await withStore(async ({ save, events }) => {
      const [first, last] = historyPages(11);
      // A lost acknowledgement makes the connector send the final page again.
      for (const page of [first, last, last])
        expect(await save([page])).toMatchObject({ ok: true });
      const split = pages.map((body, page) =>
        report(20 + page, body, {
          digest: historyDigest(),
          page,
          totalPages: pages.length,
        }),
      );
      expect(await save(split, "reader", NOW_MS + DAY_MS)).toMatchObject({
        ok: false,
        code: "invalid-input",
      });
      expect(await save(split, "reader", NOW_MS + DAY_MS + 1)).toMatchObject({
        ok: true,
        payload: { acceptedCount: pages.length },
      });
      expect(events()).toEqual([[10], [12]]);
    });
  },
);

test("pages of another split do not keep a leftover page past its day", async () => {
  await withStore(async ({ save, events }) => {
    const HOUR_MS = 3_600_000;
    const split = (revision: number, pages: Events[]) =>
      pages.map((body, page) =>
        report(revision + page, body, {
          digest: historyDigest(),
          page,
          totalPages: pages.length,
        }),
      );
    const original = split(11, [[approval], [dismissal], []]);
    for (const page of [...original, ...original.slice(1, 2)])
      expect(await save([page])).toMatchObject({ ok: true });
    // Each report sends its pages apart, so its first page is recorded alone.
    const complete: boolean[] = [];
    for (const hours of [6, 12, 18, 24, 30]) {
      const outcomes: boolean[] = [];
      for (const page of split(20 + hours, [[approval, dismissal], [], []]))
        outcomes.push(
          (await save([page], "reader", NOW_MS + hours * HOUR_MS)).ok,
        );
      complete.push(outcomes.every(Boolean));
    }
    expect(complete).toEqual([false, false, false, false, true]);
    expect(events()).toEqual([[10], [12]]);
  });
});

test("a history completed by its earliest observed page keeps later events", async () => {
  await withStore(async ({ save, events }) => {
    const [first, last] = historyPages(11);
    expect(await save([{ ...last, observedAtMs: 12 }])).toMatchObject({
      ok: true,
    });
    expect(
      await save([{ ...first, observedAtMs: 11, sourceRevision: 13 }]),
    ).toMatchObject({ ok: true });
    expect(events()).toEqual([[10], [12]]);
  });
});

test("pages newer than the superseding report wait for a fresh copy of the others", async () => {
  await withStore(async ({ save, retained, events }) => {
    const [stale] = historyPages(11);
    expect(await save([report(20, [])])).toMatchObject({ ok: true });
    const [, last] = historyPages(20);
    expect(await save([{ ...last, sourceRevision: 25 }])).toMatchObject({
      ok: true,
    });
    expect(await save([stale])).toMatchObject({ ok: true });
    expect(events()).toEqual([]);
    expect(retained().pages).toBe(1);
    expect(await save([{ ...stale, sourceRevision: 26 }])).toMatchObject({
      ok: true,
    });
    expect(events()).toEqual([[10], [12]]);
    expect(retained().pages).toBe(0);
  });
});

test("a report looks its earlier ones up by their key, however many are stored", () => {
  using f = recoveryFixture();
  const db = drizzle(f.db);
  const plans: string[] = [];
  const explained = {
    run: db.run.bind(db),
    all<T>(query: SQL): T[] {
      const plan = db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${query}`);
      plans.push(...plan.map(({ detail }) => detail));
      return db.all<T>(query);
    },
  };
  const observation = report(1, []);
  expect(
    comparePriorObservation(explained as typeof db, {
      kind: "forge",
      observation,
      repositoryId: "project",
      trust: "connector",
      coverage: "partial",
    }),
  ).toBe("none");
  expect(plans[0]).toContain("(p=? AND source=? AND event_id=?");
});
