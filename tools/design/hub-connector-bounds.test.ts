/** Retained approval pages stay bounded per reporting credential. */
import { expect, test } from "bun:test";
import type {
  ApprovalReviewEvent,
  ForgeObservation,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  type HubStorage,
  openHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import { approvalHistorySnapshotDigest } from "./hub-approval-evidence.ts";
import { fixture } from "./hub-storage-fixture.ts";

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

/** The digest of the two-page history of pull `prNumber`. */
function historyDigest(prNumber = 1): string {
  const digest = approvalHistorySnapshotDigest(
    { forgeId: "forge", repoId: "repository", pullId: String(prNumber) },
    [[approval], [dismissal]].map((events) => ({
      ...report(1, events).approvalEvidence,
    })),
  );
  if (!digest) throw new TypeError("no digest");
  return digest;
}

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

function withStore(
  run: (hub: {
    save: (
      observations: ForgeObservation[],
      credentialId?: string,
      recordedAtMs?: number,
    ) => ReturnType<HubStorage["recordConnectorBatch"]>;
    retained: () => { pages: number; bytes: number };
    events: () => unknown[][];
  }) => void,
) {
  using f = fixture();
  using store = openHubStorage(f.config);
  run({
    save: (observations, credentialId = "reader", recordedAtMs = NOW_MS) =>
      store.recordConnectorBatch(
        observations.map((observation) => ({
          kind: "forge",
          repositoryId: "repository",
          trust: "connector",
          coverage: "partial",
          observation,
        })),
        () => undefined,
        { credentialId, recordedAtMs },
      ),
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
  });
}

test("one credential's incomplete snapshots of a pull stop growing in rows and bytes", () => {
  withStore(({ save, retained, events }) => {
    // A later report without pages makes every snapshot below stale.
    expect(save([report(100, [])]).ok).toBe(true);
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
      expect(send(50, [])).toMatchObject({
        ok: true,
        payload: { acceptedCount: 0, ignoredStaleCount: 50 },
      });
    expect(retained().pages).toBe(1024);

    for (let batch = 0; batch < 12; batch++)
      expect(send(20, fullPage).ok).toBe(true);
    const full = retained();
    expect(full.bytes).toBeGreaterThan(7 * MEBIBYTE);
    expect(full.bytes).toBeLessThanOrEqual(8 * MEBIBYTE);
    for (let batch = 0; batch < 4; batch++)
      expect(send(20, fullPage).ok).toBe(true);
    expect(retained().pages).toBeLessThanOrEqual(1024);
    expect(retained().bytes).toBeLessThanOrEqual(8 * MEBIBYTE);

    // Another credential still completes a history of the same pull.
    for (const page of historyPages(200))
      expect(save([page], "other")).toMatchObject({
        ok: true,
        payload: { acceptedCount: 1 },
      });
    expect(events()).toEqual([[10], [12]]);
  });
}, 60_000);

// Filling the partition bound takes thousands of reports, about half a minute on
// a healthy CI runner and over twice that on a slow one.
test("one credential's pages across pulls stay within the partition bound", () => {
  withStore(({ save, retained, events }) => {
    const [first, last] = historyPages(1, { prNumber: 999 });
    expect(save([first], "other").ok).toBe(true);
    for (let batch = 0; batch < 100; batch++)
      expect(
        save(
          Array.from({ length: 50 }, (_, n) => {
            const prNumber = batch * 50 + n + 1_000;
            return report(
              1,
              [],
              { digest: fakeDigest(prNumber), page: 0, totalPages: 2 },
              { prNumber },
            );
          }),
          "reader",
          NOW_MS + batch,
        ).ok,
      ).toBe(true);
    // The other credential's page is counted apart and was not displaced.
    expect(retained().pages).toBe(4096 + 1);
    for (let batch = 0; batch < 45; batch++)
      expect(
        save(
          Array.from({ length: 20 }, (_, n) => {
            const prNumber = batch * 20 + n + 10_000;
            return report(
              1,
              fullPage,
              { digest: fakeDigest(prNumber), page: 0, totalPages: 2 },
              { prNumber },
            );
          }),
          "reader",
          NOW_MS + 1_000 + batch,
        ).ok,
      ).toBe(true);
    expect(retained().bytes).toBeGreaterThan(31 * MEBIBYTE);
    expect(retained().bytes).toBeLessThanOrEqual(32 * MEBIBYTE + 1024);
    expect(save([last], "other").ok).toBe(true);
    expect(events()).toEqual([[10], [12]]);
  });
}, 180_000);

test("past the bound the least recently received snapshots are dropped", () => {
  withStore(({ save, retained, events }) => {
    const [first, last] = historyPages(2_000);
    expect(save([first], "reader", NOW_MS + 5).ok).toBe(true);
    for (let batch = 0; batch < 30; batch++)
      expect(
        save(
          Array.from({ length: 50 }, (_, n) =>
            report(1, [], {
              digest: fakeDigest(batch * 50 + n + 1),
              page: 0,
              totalPages: 2,
            }),
          ),
        ).ok,
      ).toBe(true);
    expect(retained().pages).toBe(1024);
    expect(save([last]).ok).toBe(true);
    expect(events()).toEqual([[10], [12]]);
  });
}, 60_000);

test.each([
  ["head", { headSha: "c".repeat(40) }],
  ["base", { baseSha: "d".repeat(40) }],
] as const)(
  "an unchanged paged history is accepted at a new %s commit",
  (_name, moved) => {
    withStore(({ save, retained, events }) => {
      for (const page of historyPages(11)) expect(save([page]).ok).toBe(true);
      expect(events()).toEqual([[10], [12]]);
      for (const page of historyPages(13, moved))
        expect(save([page])).toMatchObject({
          ok: true,
          payload: { acceptedCount: 1, ignoredStaleCount: 0 },
        });
      expect(events()).toEqual([[10], [12]]);
      expect(retained().pages).toBe(0);
    });
  },
);

test("a push between two pages of one history does not block it", () => {
  withStore(({ save, retained, events }) => {
    const [first] = historyPages(11);
    const moved = historyPages(12, { headSha: "c".repeat(40) });
    for (const page of [first, ...moved]) expect(save([page]).ok).toBe(true);
    expect(events()).toEqual([[10], [12]]);
    expect(retained().pages).toBe(0);
  });
});

test("a credential cannot spoil the pages another credential reports", () => {
  withStore(({ save, events }) => {
    const [first, last] = historyPages(11);
    const spoiled = report(
      1,
      [{ ...approval, actorId: "other", reviewerId: "other" }],
      { digest: historyDigest(), page: 0, totalPages: 2 },
    );
    expect(save([report(5, [])]).ok).toBe(true);
    expect(save([spoiled], "other").ok).toBe(true);
    expect(save([first]).ok).toBe(true);
    expect(save([last]).ok).toBe(true);
    expect(events()).toEqual([[10], [12]]);
  });
});

test("a newer report of another history releases the superseded pages", () => {
  withStore(({ save, retained, events }) => {
    const [first, last] = historyPages(11);
    expect(save([first]).ok).toBe(true);
    const [other] = historyPages(11, { prNumber: 12 });
    expect(save([other], "other").ok).toBe(true);
    expect(retained().pages).toBe(2);
    expect(save([report(20, [])], "other").ok).toBe(true);
    // Pull 12 shares the decimal prefix of pull 1 and keeps its page.
    expect(retained().pages).toBe(1);

    // Both pages arrive after the report that superseded them.
    expect(save([first, last])).toMatchObject({
      ok: true,
      payload: { ignoredStaleCount: 2 },
    });
    expect(events()).toEqual([]);
    expect(retained().pages).toBe(1);

    for (const page of historyPages(21)) expect(save([page]).ok).toBe(true);
    expect(events()).toEqual([[10], [12]]);
    expect(retained().pages).toBe(1);
  });
});

test("an abandoned page is released a day after the Hub received it", () => {
  withStore(({ save, retained }) => {
    const [first] = historyPages(11);
    expect(save([first]).ok).toBe(true);
    const later = (recordedAtMs: number) =>
      save(
        [report(recordedAtMs, [], undefined, { prNumber: 2 })],
        "other",
        recordedAtMs,
      );
    expect(later(NOW_MS + DAY_MS).ok).toBe(true);
    expect(retained().pages).toBe(1);
    expect(later(NOW_MS + DAY_MS + 1).ok).toBe(true);
    expect(retained().pages).toBe(0);
  });
});

test("a page delivered long after its observation is not abandoned", () => {
  withStore(({ save, events }) => {
    for (const page of historyPages(11))
      expect(save([page], "reader", NOW_MS + 5 * DAY_MS).ok).toBe(true);
    expect(events()).toEqual([[10], [12]]);
  });
});

test.each([
  ["page count", [[approval], [], [dismissal]]],
  ["content", [[approval, dismissal], []]],
])(
  "a leftover page refuses another split of its history for a day, by %s",
  (_name, pages) => {
    withStore(({ save, events }) => {
      const [first, last] = historyPages(11);
      // A lost acknowledgement makes the connector send the final page again.
      for (const page of [first, last, last])
        expect(save([page]).ok).toBe(true);
      const split = pages.map((body, page) =>
        report(20 + page, body, {
          digest: historyDigest(),
          page,
          totalPages: pages.length,
        }),
      );
      expect(save(split, "reader", NOW_MS + DAY_MS)).toMatchObject({
        ok: false,
        code: "invalid-input",
      });
      expect(save(split, "reader", NOW_MS + DAY_MS + 1)).toMatchObject({
        ok: true,
        payload: { acceptedCount: pages.length },
      });
      expect(events()).toEqual([[10], [12]]);
    });
  },
);

test("pages of another split do not keep a leftover page past its day", () => {
  withStore(({ save, events }) => {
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
      expect(save([page]).ok).toBe(true);
    // Each report sends its pages apart, so its first page is recorded alone.
    const complete = [6, 12, 18, 24, 30].map((hours) =>
      split(20 + hours, [[approval, dismissal], [], []])
        .map((page) => save([page], "reader", NOW_MS + hours * HOUR_MS).ok)
        .every(Boolean),
    );
    expect(complete).toEqual([false, false, false, false, true]);
    expect(events()).toEqual([[10], [12]]);
  });
});

test("a history completed by its earliest observed page keeps later events", () => {
  withStore(({ save, events }) => {
    const [first, last] = historyPages(11);
    expect(save([{ ...last, observedAtMs: 12 }]).ok).toBe(true);
    expect(save([{ ...first, observedAtMs: 11, sourceRevision: 13 }]).ok).toBe(
      true,
    );
    expect(events()).toEqual([[10], [12]]);
  });
});

test("pages newer than the superseding report wait for a fresh copy of the others", () => {
  withStore(({ save, retained, events }) => {
    const [stale] = historyPages(11);
    expect(save([report(20, [])]).ok).toBe(true);
    const [, last] = historyPages(20);
    expect(save([{ ...last, sourceRevision: 25 }]).ok).toBe(true);
    expect(save([stale]).ok).toBe(true);
    expect(events()).toEqual([]);
    expect(retained().pages).toBe(1);
    expect(save([{ ...stale, sourceRevision: 26 }]).ok).toBe(true);
    expect(events()).toEqual([[10], [12]]);
    expect(retained().pages).toBe(0);
  });
});
