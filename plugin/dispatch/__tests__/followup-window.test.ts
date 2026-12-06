/**
 * dispatch: the follow-up window (`lib/followup-window.ts`). A host looks
 * back 7 days for merges, from the follow-up stage's start where that is
 * later, and keeps in view the merges from before it whose follow-up it
 * still owes; with no owed list (the first tick after an upgrade) it looks
 * back to the stage's start, so no owed follow-up is lost.
 */
import { describe, expect, it, mock, spyOn } from "bun:test";
import { CLOSED_WORK_MS } from "../../shared/closed-work.ts";
import { log } from "../../shared/log.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import {
  followupWindow,
  inWindow,
  keepOwedFollowups,
} from "../lib/followup-window.ts";

const NOW = parseMs("2026-12-05T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const at = (daysAgo: number) => isoFromMs(NOW - daysAgo * DAY);
const SLUG = "example-org/example-repo";
const STAGE = { slug: SLUG, since: at(30) };

/** A kept-reads store in memory. */
function store(initial: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>(Object.entries(initial));
  return {
    read: <T>(key: string) => (values.get(key) ?? null) as T | null,
    keep: (key: string, value: unknown) => void values.set(key, value),
    values,
  };
}

describe("the follow-up window", () => {
  it("looks back to the stage's start while no owed list reads", () => {
    for (const kept of [
      {},
      { [`followup:owed:${SLUG}`]: { v: 1, from: at(30), merges: { x: 1 } } },
    ]) {
      const window = followupWindow(SLUG, at(30), NOW, store(kept));
      expect(window).toEqual({
        start: at(30),
        owed: new Map(),
      });
    }
  });

  it("looks back 7 days once an owed list reads, keeping the owed merges from before it, and none from before the stage's start", () => {
    const kept = store({
      [`followup:owed:${SLUG}`]: {
        v: 1,
        from: at(30),
        merges: { "4": at(9), "5": at(2), "3": at(40) },
      },
    });
    const window = followupWindow(SLUG, at(30), NOW, kept);
    expect(window.start).toBe(isoFromMs(NOW - CLOSED_WORK_MS));
    expect([...window.owed]).toEqual([[4, at(9)]]);
    expect(inWindow(window, { number: 4, mergedAt: at(9) })).toBe(true);
    expect(inWindow(window, { number: 6, mergedAt: at(8) })).toBe(false);
    expect(inWindow(window, { number: 7, mergedAt: at(1) })).toBe(true);
  });

  it("starts at the stage's start when that is later than the look-back's", () => {
    const kept = store({
      [`followup:owed:${SLUG}`]: { v: 1, from: at(30), merges: {} },
    });
    const window = followupWindow(SLUG, at(2), NOW, kept);
    expect(window).toEqual({ start: at(2), owed: new Map() });
  });

  it("keeps owed a merge planned done until its marker carries the answer, so another host never runs it again", () => {
    const kept = store();
    const marker = (id: number, run: Record<string, unknown>) => ({
      id,
      login: "dispatcher",
      createdAt: at(9),
      trusted: true,
      run,
    });
    keepOwedFollowups(
      STAGE,
      [
        // This host's outcome says done; the answer is not on the marker yet.
        {
          number: 4,
          mergedAt: at(9),
          markers: [marker(41, { kind: "tick", record: "r4" })],
        },
        {
          number: 5,
          mergedAt: at(9),
          markers: [
            marker(51, { kind: "tick", record: "r5", outcome: "done" }),
          ],
        },
        {
          number: 6,
          mergedAt: at(9),
          markers: [marker(61, { kind: "manual", done: true })],
        },
      ] as never,
      ["PR #4", "PR #5", "PR #6"].map((target) => ({
        target,
        class: "followup-done" as const,
        why: "done",
      })),
      [],
      kept,
    );
    expect(kept.values.get(`followup:owed:${SLUG}`)).toEqual({
      v: 1,
      from: at(30),
      merges: { "4": at(9) },
    });
  });

  it("lets go of a merge planned done whose marker already carries an answer, which this host never writes again", () => {
    const kept = store();
    const marker = (id: number, run: Record<string, unknown>) => ({
      id,
      login: "dispatcher",
      createdAt: at(9),
      trusted: true,
      run,
    });
    keepOwedFollowups(
      STAGE,
      [
        // This host's outcome record says done; an earlier settle answered failed.
        {
          number: 4,
          mergedAt: at(9),
          markers: [
            marker(41, {
              kind: "tick",
              record: "r4",
              host: "h1",
              outcome: "failed",
            }),
          ],
        },
        // Its markers did not read: whether an answer is owed is not known.
        { number: 5, mergedAt: at(9), markers: { unreadable: "timed out" } },
        // Its marker does not read.
        {
          number: 6,
          mergedAt: at(9),
          markers: [marker(61, { kind: "unreadable", reason: "garbled" })],
        },
      ] as never,
      ["PR #4", "PR #5", "PR #6"].map((target) => ({
        target,
        class: "followup-done" as const,
        why: "done",
      })),
      [],
      kept,
    );
    expect(kept.values.get(`followup:owed:${SLUG}`)).toEqual({
      v: 1,
      from: at(30),
      merges: { "5": at(9), "6": at(9) },
    });
  });

  it("keeps as owed every merge a tick planned other than done", () => {
    const kept = store();
    keepOwedFollowups(
      STAGE,
      [
        { number: 4, mergedAt: at(9), markers: [] },
        {
          number: 5,
          mergedAt: at(2),
          markers: [
            {
              id: 51,
              login: "maintainer",
              createdAt: at(2),
              trusted: true,
              run: { kind: "manual", done: true },
            },
          ],
        },
        { number: 6, mergedAt: at(1), markers: [] },
      ] as never,
      [
        { target: "PR #5", class: "followup-done", why: "done" },
        { target: "PR #6", class: "followup-held", why: "a person's run" },
      ],
      [],
      kept,
    );
    expect(kept.values.get(`followup:owed:${SLUG}`)).toEqual({
      v: 1,
      from: at(30),
      merges: { "4": at(9), "6": at(1) },
    });
  });

  it("warns when the owed list does not save, or does not read, and looks back to the stage's start", () => {
    const warn = spyOn(log, "warn").mockImplementation(() => undefined);
    const broken = () => {
      throw new Error("database is locked");
    };
    try {
      keepOwedFollowups(STAGE, [], [], [], { read: () => null, keep: broken });
      expect(warn).toHaveBeenCalledTimes(1);
      for (const read of [
        broken,
        <T>() => ({ v: 1, from: at(30), merges: { x: 1 } }) as T,
      ])
        expect(followupWindow(SLUG, at(30), NOW, { read }).start).toBe(at(30));
      expect(warn).toHaveBeenCalledTimes(3);
      followupWindow(SLUG, at(30), NOW, store());
      expect(warn).toHaveBeenCalledTimes(3);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps an owed merge a tick did not see, and lets one it saw outside the label scope go", () => {
    const kept = store({
      [`followup:owed:${SLUG}`]: {
        v: 1,
        from: at(30),
        merges: { "4": at(9), "5": at(8) },
      },
    });
    keepOwedFollowups(
      STAGE,
      [{ number: 6, mergedAt: at(1), markers: [] }] as never,
      [],
      [5],
      kept,
    );
    expect(kept.values.get(`followup:owed:${SLUG}`)).toEqual({
      v: 1,
      from: at(30),
      merges: { "4": at(9), "6": at(1) },
    });
  });

  it("writes nothing over a list it could not read", () => {
    const warn = spyOn(log, "warn").mockImplementation(() => undefined);
    const keep = mock(() => undefined);
    try {
      keepOwedFollowups(
        STAGE,
        [{ number: 6, mergedAt: at(1), markers: [] }] as never,
        [],
        [],
        {
          read: () => {
            throw new Error("database is locked");
          },
          keep,
        },
      );
      expect(keep).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("looks back to a stage start earlier than any the list has looked from, and then records it", () => {
    const kept = store();
    keepOwedFollowups({ slug: SLUG, since: at(10) }, [], [], [], kept);
    expect(followupWindow(SLUG, at(30), NOW, kept).start).toBe(at(30));
    keepOwedFollowups(STAGE, [], [], [], kept);
    keepOwedFollowups({ slug: SLUG, since: at(10) }, [], [], [], kept);
    for (const since of [at(30), at(10)])
      expect(followupWindow(SLUG, since, NOW, kept).start).toBe(
        isoFromMs(NOW - CLOSED_WORK_MS),
      );
  });
});
