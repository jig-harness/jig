import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import type {
  IntakeInventorySubmitRequest,
  TrackerObservedRequest,
} from "@jig/protocol/contract";
import type { Wire } from "@jig/protocol/bindings/integration";
import { coverGap, type Gap, recordGap } from "../gaps.ts";
import { poll, type PollOptions, type ReadContext } from "../main.ts";
import {
  ack,
  body,
  fixture,
  read,
  refusal,
  target,
  tracker,
} from "./poller-fixture.ts";

const PAGES = 5;
const LOST = "dependency-unavailable";

/** A source of five one-item pages, some of which it cannot supply whole. Each
 * page's cursor is its number; the first page has none. */
function paged(options: PollOptions, missing: ReadonlySet<number>) {
  const reads: { cursor: string | null; until?: string | null }[] = [];
  const sent: string[] = [];
  const run: PollOptions = {
    ...options,
    limits: { ...options.limits, maxPages: 20, maxSpend: 100 },
    source: {
      kind: "observations",
      readCost: 1,
      async readPage({ cursor, repair }) {
        reads.push({ cursor, ...(repair ? { until: repair.until } : {}) });
        const page = Number(cursor ?? 0);
        const next = String(page + 1);
        if (page >= PAGES)
          return {
            kind: "tracker.observed",
            observations: [],
            nextCursor: cursor,
            done: true,
          };
        return {
          kind: "tracker.observed",
          observations: [tracker(`item-${page}`)],
          nextCursor: next,
          done: repair ? next === repair.until : page === PAGES - 1,
          gap: missing.has(page),
        };
      },
    },
    async send(wire, signal) {
      const request = read(wire, "tracker.observed") as TrackerObservedRequest;
      sent.push(request.payload.observations[0]?.itemId ?? "");
      return options.send(wire, signal);
    },
  };
  return { run, reads, sent };
}

async function stored({ checkpointPath }: PollOptions) {
  return JSON.parse(await readFile(checkpointPath, "utf8"));
}

/** The ranges the checkpoint says are missing. */
const missingRanges = async (options: PollOptions) =>
  (await stored(options)).gaps.map(({ from, to }: Gap) => [from, to]);

describe("a recorded gap", () => {
  test("is cleared only by a repair that reads its range", async () => {
    await fixture(async (options) => {
      const missing = new Set([2]);
      const { run, reads, sent } = paged(options, missing);
      expect(await poll(run)).toMatchObject({
        status: "incomplete",
        incomplete: true,
        openGaps: 1,
      });
      expect(await missingRanges(run)).toEqual([["2", "3"]]);
      // The source recovers. A later sync reads on from its own cursor, and a
      // reader restored from this checkpoint still knows what is missing.
      missing.clear();
      const backup = await readFile(run.checkpointPath);
      const later = await poll(run);
      expect(later).toMatchObject({ status: "incomplete", openGaps: 1 });
      expect(later.lastCompletedAtMs).toBeUndefined();
      await writeFile(run.checkpointPath, backup);
      expect(await missingRanges(run)).toEqual([["2", "3"]]);

      reads.length = 0;
      sent.length = 0;
      const before = options.clock?.wallMs() ?? Date.now();
      const repaired = await poll({ ...run, repair: true });
      expect(reads).toEqual([{ cursor: "2", until: "3" }]);
      expect(sent).toEqual(["item-2"]);
      expect(repaired).toMatchObject({
        status: "complete",
        incomplete: false,
        pages: 1,
        openGaps: 0,
        lastRepair: {
          reason: "missing-page",
          repairedBy: target.credentialId,
          method: "range-read",
        },
      });
      // Only a sync that reaches the source's end says how far it has come.
      expect(repaired.lastCompletedAtMs).toBeUndefined();
      expect(repaired.lastRepair?.repairedAtMs).toBeGreaterThanOrEqual(before);
      expect(repaired.lastRepair?.recordedAtMs).toBeLessThanOrEqual(before);
      expect(await stored(run)).toMatchObject({
        cursor: "5",
        gaps: [],
        repairs: [{ from: "2", to: "3", gapId: expect.any(String) }],
      });
      // With nothing missing, a repair reads nothing.
      reads.length = 0;
      expect(await poll({ ...run, repair: true })).toMatchObject({
        status: "complete",
        reads: 0,
      });
      expect(reads).toEqual([]);
    });
  });

  test("keeps the part a partial repair did not cover", async () => {
    await fixture(async (options) => {
      const missing = new Set([0, 2, 3]);
      const { run, reads } = paged(options, missing);
      expect(await poll(run)).toMatchObject({ openGaps: 2 });
      expect(await missingRanges(run)).toEqual([
        [null, "1"],
        ["2", "4"],
      ]);
      missing.delete(0);
      missing.delete(2);
      reads.length = 0;
      expect(await poll({ ...run, repair: true })).toMatchObject({
        status: "incomplete",
        openGaps: 1,
        pages: 3,
      });
      // The page that is still missing is tried once in a run.
      expect(reads).toEqual([
        { cursor: null, until: "1" },
        { cursor: "2", until: "4" },
        { cursor: "3", until: "4" },
      ]);
      expect(await missingRanges(run)).toEqual([["3", "4"]]);
      expect((await stored(run)).repairs).toMatchObject([
        { from: null, to: "1" },
        { from: "2", to: "3" },
      ]);
      missing.clear();
      reads.length = 0;
      expect(await poll({ ...run, repair: true })).toMatchObject({
        status: "complete",
      });
      expect(reads).toEqual([{ cursor: "3", until: "4" }]);
      expect((await stored(run)).repairs).toMatchObject([
        { from: null, to: "1" },
        { from: "2", to: "4" },
      ]);
    });
  });

  test("keeps a page in its middle that is still missing", async () => {
    await fixture(async (options) => {
      const missing = new Set([1, 2, 3]);
      const { run } = paged(options, missing);
      await poll(run);
      expect(await missingRanges(run)).toEqual([["1", "4"]]);
      missing.delete(1);
      missing.delete(3);
      expect(await poll({ ...run, repair: true })).toMatchObject({
        status: "incomplete",
        openGaps: 1,
      });
      expect(await missingRanges(run)).toEqual([["2", "3"]]);
    });
  });

  test("stays open when the Hub never acknowledges the repair", async () => {
    await fixture(async (options) => {
      const missing = new Set([2]);
      const { run, reads } = paged(options, missing);
      await poll(run);
      missing.clear();
      const bodies: string[] = [];
      const lost = {
        ...run,
        repair: true,
        async send(wire: Wire): Promise<string> {
          bodies.push(wire.body);
          throw new Error("the reply was lost");
        },
      };
      expect(await poll(lost)).toMatchObject({
        status: LOST,
        openGaps: 1,
      });
      expect(await missingRanges(run)).toEqual([["2", "3"]]);
      // An ordinary run sends the saved repair page again, then syncs on.
      reads.length = 0;
      const resumed = await poll({
        ...run,
        async send(wire, signal) {
          bodies.push(wire.body);
          return run.send(wire, signal);
        },
      });
      expect(resumed).toMatchObject({ status: "complete", openGaps: 0 });
      expect(bodies[1]).toBe(bodies[0]);
      expect(reads).toEqual([{ cursor: "5" }]);
    });
  });

  test("is not cleared by sending an ordinary page again", async () => {
    await fixture(async (options) => {
      const { run, sent } = paged(options, new Set([2]));
      let drop = true;
      const flaky: PollOptions = {
        ...run,
        async send(wire, signal) {
          const reply = await run.send(wire, signal);
          if (!drop || !wire.body.includes('"item-2"')) return reply;
          drop = false;
          throw new Error("the reply was lost");
        },
      };
      expect(await poll(flaky)).toMatchObject({ status: LOST });
      expect(await poll(flaky)).toMatchObject({
        status: "incomplete",
        openGaps: 1,
      });
      expect(sent.filter((item) => item === "item-2")).toHaveLength(2);
      expect(await missingRanges(run)).toEqual([["2", "3"]]);
    });
  });

  test("stays open when the Hub refuses the repair page for good", async () => {
    await fixture(async (options) => {
      const missing = new Set([2]);
      const { run } = paged(options, missing);
      await poll(run);
      missing.clear();
      const refused = await poll({
        ...run,
        repair: true,
        async send(wire) {
          const request = read(
            wire,
            "tracker.observed",
          ) as TrackerObservedRequest;
          return refusal(request.kind, request.id, "stale-revision");
        },
      });
      expect(refused).toMatchObject({
        status: "incomplete",
        openGaps: 1,
        refused: 1,
        lastRefusal: { code: "stale-revision" },
      });
      expect(refused.lastRepair).toBeUndefined();
      expect(await stored(run)).toMatchObject({
        cursor: "5",
        gaps: [{ from: "2", to: "3" }],
        lastRefusal: { cursor: "2" },
      });
    });
  });

  test("keeps multiple permanent refusals repairable after the sync advances", async () => {
    await fixture(async (options) => {
      const { run, reads, sent } = paged(options, new Set());
      const invalid = new Set(["item-0", "item-2"]);
      const strict: PollOptions = {
        ...run,
        async send(wire, signal) {
          const { id, kind, payload } = read(
            wire,
            "tracker.observed",
          ) as TrackerObservedRequest;
          const itemId = payload.observations[0]?.itemId ?? "";
          if (!invalid.has(itemId)) return run.send(wire, signal);
          sent.push(itemId);
          return refusal(kind, id, "stale-revision");
        },
      };
      const ranges = [
        [null, "1"],
        ["2", "3"],
      ];
      await poll(strict);
      expect(await missingRanges(run)).toEqual(ranges);
      // Nothing is accepted between these repairs, and none of them waits.
      for (let repairs = 0; repairs < 3; repairs += 1) {
        reads.length = 0;
        expect(await poll({ ...strict, repair: true })).toMatchObject({
          status: "incomplete",
          openGaps: 2,
          refused: 2,
        });
        expect(reads).toEqual([
          { cursor: null, until: "1" },
          { cursor: "2", until: "3" },
        ]);
        expect(await missingRanges(run)).toEqual(ranges);
        expect((await stored(run)).pending).toBeUndefined();
      }
      // The refusal names the page that was read for the repair.
      invalid.delete("item-2");
      await poll({ ...strict, repair: true });
      expect((await stored(run)).lastRefusal).toMatchObject({ cursor: null });
      sent.length = 0;
      expect(await poll(strict)).toMatchObject({ openGaps: 1, refused: 0 });
      expect(sent).toEqual([]);
      invalid.clear();
      expect(await poll({ ...strict, repair: true })).toMatchObject({
        status: "complete",
      });
    });
  });

  test("an ambiguous refusal during repair leaves the gap without blocking the next sync", async () => {
    await fixture(async (options) => {
      const missing = new Set([2]);
      const { run } = paged(options, missing);
      await poll(run);
      missing.clear();
      const sent: string[] = [];
      let refuse = true;
      const repair: PollOptions = {
        ...run,
        repair: true,
        async send(wire, signal) {
          sent.push(wire.body);
          const { id, kind } = read(
            wire,
            "tracker.observed",
          ) as TrackerObservedRequest;
          if (refuse) return refusal(kind, id, "invalid-request");
          return run.send(wire, signal);
        },
      };
      expect(await poll(repair)).toMatchObject({
        status: "invalid-request",
        refused: 0,
        openGaps: 1,
      });
      expect(await missingRanges(run)).toEqual([["2", "3"]]);
      expect((await stored(run)).pending).toMatchObject({
        repairOf: expect.any(String),
      });

      expect(await poll(run)).toMatchObject({
        status: "incomplete",
        openGaps: 1,
      });
      expect(await missingRanges(run)).toEqual([["2", "3"]]);
      expect((await stored(run)).pending).toBeUndefined();
      refuse = false;
      expect(await poll(repair)).toMatchObject({
        status: "complete",
        openGaps: 0,
      });
      expect(sent).toHaveLength(2);
      expect(sent[1]).not.toBe(sent[0]);
    });
  });

  test("a refused repair leaves later recorded ranges repairable", async () => {
    await fixture(async (options) => {
      const missing = new Set([0, 2]);
      const { run, reads } = paged(options, missing);
      expect(await poll(run)).toMatchObject({ openGaps: 2 });
      missing.clear();
      const repair: PollOptions = {
        ...run,
        repair: true,
        async send(wire, signal) {
          const { id, kind, payload } = read(
            wire,
            "tracker.observed",
          ) as TrackerObservedRequest;
          if (payload.observations[0]?.itemId === "item-0")
            return refusal(kind, id, "invalid-request");
          return run.send(wire, signal);
        },
      };
      expect(await poll(repair)).toMatchObject({
        status: "invalid-request",
        openGaps: 2,
      });
      reads.length = 0;
      expect(await poll(repair)).toMatchObject({
        status: "invalid-request",
        openGaps: 1,
        lastRepair: { method: "range-read" },
      });
      expect(reads[0]).toEqual({ cursor: "2", until: "3" });
      expect(await missingRanges(run)).toEqual([[null, "1"]]);
    });
  });

  test("is reached although older ones stay missing", async () => {
    await fixture(async (options) => {
      const missing = new Set([0, 2, 4]);
      const { run, reads } = paged(options, missing);
      await poll(run);
      missing.delete(4);
      const short: PollOptions = {
        ...run,
        repair: true,
        limits: { ...run.limits, maxPages: 2 },
      };
      expect(await poll(short)).toMatchObject({ openGaps: 3 });
      reads.length = 0;
      expect(await poll(short)).toMatchObject({ openGaps: 2 });
      expect(reads[0]).toEqual({ cursor: "4", until: "5" });
    });
  });

  test("at the end of the source runs to that end", async () => {
    await fixture(async (options) => {
      let behind = true;
      const { run, reads } = paged(options, new Set());
      const { source } = run;
      if (source.kind !== "observations") throw new Error("expected pages");
      const trailing: PollOptions = {
        ...run,
        source: {
          ...source,
          async readPage(context: ReadContext) {
            const page = await source.readPage(context);
            return page.observations.length === 0 && behind
              ? { ...page, gap: true }
              : page;
          },
        },
      };
      await poll(trailing);
      for (let sync = 0; sync < 2; sync += 1)
        expect(await poll(trailing)).toMatchObject({ openGaps: 1 });
      expect(await missingRanges(run)).toEqual([["5", null]]);
      expect(await poll({ ...trailing, repair: true })).toMatchObject({
        status: "incomplete",
        openGaps: 1,
      });
      behind = false;
      reads.length = 0;
      expect(await poll({ ...trailing, repair: true })).toMatchObject({
        status: "complete",
      });
      expect(reads).toEqual([{ cursor: "5", until: null }]);
    });
  });

  test("of unknown place from an older checkpoint is read from the start", async () => {
    await fixture(async (options) => {
      const { run, reads } = paged(options, new Set([2]));
      await poll(run);
      const { gaps: _gaps, repairs: _repairs, ...older } = await stored(run);
      await writeFile(
        run.checkpointPath,
        JSON.stringify({ ...older, gapInProgress: true }),
      );
      reads.length = 0;
      const repaired = paged(options, new Set());
      expect(await poll({ ...repaired.run, repair: true })).toMatchObject({
        status: "complete",
        pages: 5,
        lastRepair: { recordedAtMs: older.lastGapAtMs },
      });
      expect(repaired.reads[0]).toEqual({ cursor: null, until: "5" });
    });
  });

  test("that the checkpoint does not know stops the poll", async () => {
    await fixture(async (options) => {
      const missing = new Set([2]);
      const { run } = paged(options, missing);
      await poll(run);
      const checkpoint = await stored(run);
      const [gap] = checkpoint.gaps;
      for (const damaged of [
        { ...checkpoint, gaps: [{ ...gap, reason: "other" }] },
        { ...checkpoint, gaps: [{ ...gap, to: gap.from }] },
        { ...checkpoint, gaps: undefined },
        { ...checkpoint, repairs: [{ ...gap, gapId: gap.id }] },
      ]) {
        await writeFile(run.checkpointPath, JSON.stringify(damaged));
        expect(await poll(run)).toMatchObject({ status: "invalid-checkpoint" });
      }
    });
  });
});

describe("an unfinished inventory scan", () => {
  /** A scan of one page, complete or not, whose boundary may have expired. */
  function scans(options: PollOptions) {
    const state = { complete: false, expired: false, starts: 0 };
    const run: PollOptions = {
      ...options,
      source: {
        kind: "inventory",
        readCost: 1,
        async readPage() {
          return {
            consistencyMode: "individually-confirmed",
            snapshotToken: "inventory",
            presentIds: ["item-1"],
            nextCursor: null,
            complete: state.complete,
          };
        },
      },
      async send(wire) {
        if (wire.path.endsWith("/submit")) {
          const request = read(
            wire,
            "intake.inventory.submit",
          ) as IntakeInventorySubmitRequest;
          return body(request.kind, ack(request.id, 1));
        }
        const { id } = read(wire, "intake.inventory.start") as { id: string };
        state.starts += 1;
        const issuedAtMs =
          (options.clock?.wallMs() ?? Date.now()) -
          (state.expired ? 900_001 : 0);
        return body("intake.inventory.start", {
          kind: "intake.inventory.boundary",
          v: 1,
          id: "boundary",
          replyTo: id,
          payload: {
            scanBoundaryId: "a".repeat(32),
            sourceInstanceId: target.sourceInstanceId,
            scope: target.scope,
            grantRevision: 2,
            baselineEvidenceRevision: 1,
            issuedAtMs,
            expiresAtMs: issuedAtMs + 900_000,
            maxPageItems: 1,
          },
        });
      },
    };
    return { run, state };
  }

  test("is repaired by a complete scan, not by starting another", async () => {
    await fixture(async (options) => {
      const { run, state } = scans(options);
      expect(await poll({ ...run, repair: true })).toMatchObject({ reads: 0 });
      expect(state.starts).toBe(0);
      state.expired = true;
      expect(await poll(run)).toMatchObject({
        status: "scan-boundary-expired",
        openGaps: 1,
      });
      state.expired = false;
      expect(
        await poll({ ...run, limits: { ...run.limits, maxSpend: 0 } }),
      ).toMatchObject({ status: "spend-limit", openGaps: 1 });
      for (const repair of [false, true])
        expect(await poll({ ...run, repair })).toMatchObject({
          status: "incomplete",
          pages: 1,
          openGaps: 1,
        });
      expect((await stored(run)).gaps).toMatchObject([
        { reason: "incomplete-scan", from: null, to: null },
      ]);
      state.complete = true;
      expect(await poll({ ...run, repair: true })).toMatchObject({
        status: "complete",
        incomplete: false,
        openGaps: 0,
        lastRepair: {
          reason: "incomplete-scan",
          method: "complete-scan",
          repairedBy: target.credentialId,
        },
      });
    });
  });
});

describe("the gap log", () => {
  const missing = (from: string, to: string | null) =>
    ({ reason: "missing-page", from, to, recordedAtMs: 1 }) as const;

  test("joins its newest gaps rather than forget one", () => {
    const cursor = (at: number) =>
      `${String(at).padStart(4, "0")}-`.padEnd(8192, "x");
    let log: Parameters<typeof recordGap>[0] = { gaps: [], repairs: [] };
    for (let at = 0; at < 200; at += 1)
      log = recordGap(log, missing(cursor(at * 2), cursor(at * 2 + 1)));
    expect(JSON.stringify(log.gaps).length).toBeLessThanOrEqual(384 * 1024);
    expect(log.gaps.length).toBeGreaterThan(10);
    expect(log.gaps[0]).toMatchObject({ from: cursor(0), to: cursor(1) });
    expect(log.gaps.at(-1)?.to).toBe(cursor(399));
  });

  test("keeps the newest repairs", () => {
    let log: Parameters<typeof recordGap>[0] = { gaps: [], repairs: [] };
    for (let at = 0; at < 400; at += 1) {
      const from = `${at}-`.padEnd(1024, "x");
      log = recordGap(log, missing(from, `${at}+`));
      const [gap] = log.gaps;
      if (!gap) throw new Error("expected a gap");
      ({ log } = coverGap(
        log,
        gap.id,
        { nextCursor: `${at}+`, done: true, gap: false },
        { repairedAtMs: at, repairedBy: "reader" },
      ));
    }
    expect(log.gaps).toEqual([]);
    expect(log.repairs.length).toBeLessThan(400);
    expect(log.repairs.at(-1)?.repairedAtMs).toBe(399);
    expect(JSON.stringify(log.repairs).length).toBeLessThanOrEqual(128 * 1024);
  });
});
