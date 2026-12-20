import { expect, test } from "bun:test";
import type {
  ForgeObservation,
  TrackerObservation,
} from "../../packages/protocol/src/contract/entry.ts";
import { CLOCK_MS } from "./hub-server-data.ts";
import {
  accepted,
  ci,
  forge,
  refused,
  tracker,
  withIntake,
} from "./hub-source-intake-fixture.ts";

test("a later re-read of an unchanged revision is a repeat and its batch-mates are recorded", async () => {
  await withIntake(async ({ db, report }) => {
    const later = CLOCK_MS + 30_000;
    const stored = () =>
      db
        .query<{ event_id: string; details: string }, []>(
          "SELECT event_id,details FROM observation ORDER BY event_id",
        )
        .all();
    const cases = [
      {
        kind: "tracker.observed" as const,
        first: tracker,
        fresh: { ...tracker, itemId: "item-2" },
        conflict: { state: "closed" },
        other: { ...tracker, itemId: "item-3" },
      },
      {
        kind: "forge.observed" as const,
        first: forge,
        fresh: { ...forge, prNumber: 8 },
        conflict: { title: "Changed" },
        other: { ...forge, prNumber: 9 },
      },
      {
        kind: "ci.observed" as const,
        first: ci,
        fresh: { ...ci, runId: "run-2" },
        conflict: { status: "passed" },
        other: { ...ci, runId: "run-3" },
      },
    ];
    for (const { kind, first, fresh, conflict, other } of cases) {
      const send = (observations: unknown[]) =>
        report({ kind, observations } as Parameters<typeof report>[0]);
      accepted(await send([first]));
      const before = stored();
      const reply = accepted(
        await send([{ ...first, observedAtMs: later }, fresh]),
      );
      expect(reply, kind).toMatchObject({
        acceptedCount: 1,
        ignoredStaleCount: 1,
      });
      expect(stored().length, kind).toBe(before.length + 1);
      expect(
        stored().filter((row) =>
          before.some((b) => b.event_id === row.event_id),
        ),
        kind,
      ).toEqual(before);
      const rows = stored().length;
      refused(
        await send([{ ...first, observedAtMs: later, ...conflict }, other]),
        409,
        "stale-revision",
      );
      expect(stored().length, kind).toBe(rows);
    }
  });
});

test("an exact replay of an accepted revision after a dispute is a repeat", async () => {
  await withIntake(async ({ report, db }) => {
    const send = (
      sourceRevision: number,
      eventRevision: number,
      extra: TrackerObservation[] = [],
    ) =>
      report({
        kind: "tracker.observed",
        observations: [
          {
            ...tracker,
            sourceRevision,
            deliveryHistory: {
              coverage: "complete",
              events: [
                {
                  eventId: "start",
                  eventKind: "workflow",
                  revision: eventRevision,
                  occurredAtMs: CLOCK_MS,
                  state: "open",
                },
              ],
            },
          },
          ...extra,
        ],
      });
    const disputes = () =>
      db
        .query(
          "SELECT COUNT(*) FROM event_record WHERE family='connector-dispute'",
        )
        .values();
    accepted(await send(1, 2));
    accepted(await send(2, 1));
    expect(disputes()).toEqual([[1]]);
    expect(
      accepted(await send(1, 2, [{ ...tracker, itemId: "item-2" }])),
    ).toMatchObject({ acceptedCount: 1, ignoredStaleCount: 1 });
    expect(disputes()).toEqual([[1]]);
  });
});

test("replaying an earlier revision after a history correction is a repeat, not a dispute", async () => {
  await withIntake(async ({ report, db }) => {
    const landed = (
      sourceRevision: number,
      revision: number,
      occurredAtMs: number,
    ): ForgeObservation => ({
      ...forge,
      state: "merged",
      sourceRevision,
      landed: {
        eventId: "landed",
        revision,
        occurredAtMs,
        beforeSha: forge.baseSha,
        afterSha: forge.headSha,
      },
    });
    const disputes = () =>
      db
        .query(
          "SELECT COUNT(*) FROM event_record WHERE family='connector-dispute'",
        )
        .values();
    accepted(
      await report({
        kind: "forge.observed",
        observations: [landed(1, 1, CLOCK_MS)],
      }),
    );
    accepted(
      await report({
        kind: "forge.observed",
        observations: [landed(2, 2, CLOCK_MS - 1)],
      }),
    );
    expect(
      accepted(
        await report({
          kind: "forge.observed",
          observations: [landed(1, 1, CLOCK_MS), { ...forge, prNumber: 8 }],
        }),
      ),
    ).toMatchObject({ acceptedCount: 1, ignoredStaleCount: 1 });
    expect(disputes()).toEqual([[0]]);
  });
});

test("replaying complete tracker history after a later revision added a transition is a repeat", async () => {
  await withIntake(async ({ report }) => {
    const event = (eventId: string, occurredAtMs: number, state: string) => ({
      eventId,
      eventKind: "workflow" as const,
      revision: 1,
      occurredAtMs,
      state,
    });
    const start = event("start", CLOCK_MS - 2, "draft");
    const middle = event("middle", CLOCK_MS - 1, "review");
    const end = event("end", CLOCK_MS, "open");
    const send = (sourceRevision: number, events: (typeof start)[]) =>
      report({
        kind: "tracker.observed",
        observations: [
          {
            ...tracker,
            sourceRevision,
            deliveryHistory: { coverage: "complete", events },
          },
        ],
      });
    accepted(await send(1, [start, end]));
    accepted(await send(2, [start, middle, end]));
    expect(accepted(await send(1, [start, end]))).toMatchObject({
      acceptedCount: 0,
      ignoredStaleCount: 1,
    });
  });
});
