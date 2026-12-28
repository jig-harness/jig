import { expect, test } from "bun:test";
import { LiveViewer } from "../live-viewer.ts";
import { ServerClock } from "../merge-evidence.ts";
import { ViewerError } from "../protocol.ts";
import {
  fullPages,
  pageAnswered,
  pageFailure,
  pageSmaller,
  type SnapshotLoad,
} from "../viewer-rules.ts";
import { checking, heartbeat, hello, snapshot } from "./fixtures.ts";
import { fixture, pending, respond, until } from "./live-viewer-fixture.ts";

function load(): SnapshotLoad {
  return {
    views: ["work"],
    authority: {} as SnapshotLoad["authority"],
    signal: new AbortController().signal,
    resumable: true,
    ...fullPages(),
    waits: 0,
  };
}

/** The sizes one page is asked for with until the load gives up. */
function sizes(error: unknown, cursor: string | undefined) {
  const page = load();
  const asked = [page.size];
  while (pageFailure(error, page, cursor) === "smaller") {
    pageSmaller(page, error);
    asked.push(page.size);
  }
  return asked;
}

test("a slow first page never turns a load into pages of a few rows", () => {
  const late = new DOMException("late", "TimeoutError");
  expect(sizes(late, undefined)).toEqual([200, 100, 50]);
  // A later page costs the hub only its own rows, so a slow link is the reason.
  expect(sizes(late, "page-two").at(-1)).toBe(1);
  // A page over the byte limit has to shrink until it fits.
  expect(sizes(new ViewerError("payload-too-large"), undefined).at(-1)).toBe(1);
});

test("pages grow back to full size after a stall", () => {
  const page = load();
  const late = new DOMException("late", "TimeoutError");
  while (pageFailure(late, page, "page-two") === "smaller")
    pageSmaller(page, late);
  expect(page.size).toBe(1);
  pageAnswered(page, 250);
  expect(page.size).toBe(2);
  // Each fast page doubles straight back to full size; a stall leaves cap alone.
  for (const expected of [4, 8, 16, 32, 64, 128, 200]) {
    pageAnswered(page, 10);
    expect(page.size).toBe(expected);
  }
  // A slow page leaves the size alone rather than swinging back up at once.
  pageAnswered(page, 4_000);
  expect(page.size).toBe(200);
  pageSmaller(page, late);
  expect(page.size).toBe(100);
  pageAnswered(page, 4_000);
  expect(page.size).toBe(100);
});

test("a grown size that misses its deadline lowers the cap instead of swinging", () => {
  const page = load();
  const late = new DOMException("late", "TimeoutError");
  // Timeout at 200, fast at 100, back to 200, timeout: next growth stops below 200.
  expect(pageFailure(late, page, "page-two")).toBe("smaller");
  pageSmaller(page, late);
  expect(page.size).toBe(100);
  pageAnswered(page, 500);
  expect(page.size).toBe(200);
  expect(pageFailure(late, page, "page-two")).toBe("smaller");
  pageSmaller(page, late);
  expect(page.size).toBe(100);
  pageAnswered(page, 500);
  expect(page.size).toBe(150);
  expect(page.size).toBeLessThan(200);
});

test("a load converges below a size that always misses its deadline", () => {
  const page = load();
  const late = new DOMException("late", "TimeoutError");
  const missedSizes: number[] = [];
  // 100 rows answer quickly, and anything larger always misses the deadline.
  for (let answered = 0; answered < 100; ) {
    if (page.size > 100) {
      missedSizes.push(page.size);
      expect(pageFailure(late, page, "page-two")).toBe("smaller");
      pageSmaller(page, late);
      continue;
    }
    pageAnswered(page, 500);
    answered += 1;
  }
  expect(missedSizes).toEqual([200, 200, 150, 113]);
  expect(page.size).toBe(85);
});

test("answering at a grown size clears the growth guard before a later stall", () => {
  const page = load();
  const late = new DOMException("late", "TimeoutError");
  pageSmaller(page, late);
  expect(page.size).toBe(100);
  pageAnswered(page, 500);
  expect(page.size).toBe(200);
  // 200 answered (even slowly), so a later timeout starts a fresh shrink without lowering cap.
  pageAnswered(page, 4_000);
  pageSmaller(page, late);
  expect(page.size).toBe(100);
  pageAnswered(page, 500);
  expect(page.size).toBe(200);
});

test("a page over the byte limit is not grown back to the size that failed", () => {
  const page = load();
  const large = new ViewerError("payload-too-large");
  expect(pageFailure(large, page, "page-two")).toBe("smaller");
  pageSmaller(page, large);
  expect(page.size).toBe(100);
  pageAnswered(page, 10);
  expect(page.size).toBe(150);
  pageAnswered(page, 10);
  expect(page.size).toBe(150);
});

test("a page too large or too slow for the link is asked for again in smaller parts", async () => {
  const asked: [string | undefined, number | undefined][] = [];
  const total = 7;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot") {
        const { pageCursor, limit = 50 } = message.payload;
        asked.push([pageCursor, limit]);
        const from = Number(pageCursor ?? 0);
        // A page over the link's byte limit is asked for in smaller parts;
        // more than three on a later page stall until its deadline aborts them.
        if (limit > 6)
          return new Response(`{"rows":"${"x".repeat(4_194_304)}"}`, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        if (from > 0 && limit > 3) return pending(signal);
        const to = Math.min(total, from + limit);
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          rows: Array.from({ length: to - from }, (_, i) => ({
            ...checking,
            workId: `w${from + i}`,
          })),
          page: {
            ...snapshot.page,
            hasMore: to < total,
            nextCursor: to < total ? String(to) : null,
          },
        });
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }),
    new ServerClock(() => 0),
  );
  try {
    viewer.setActive(true);
    const state = await until(viewer, ({ phase }) => phase === "live", 12_000);
    expect(state.view?.rows.size).toBe(total);
    // Each smaller ask goes on from the same page, never from the start; a
    // page that answers well within its deadline grows the size back.
    expect(asked).toEqual([
      [undefined, 200],
      [undefined, 100],
      [undefined, 50],
      [undefined, 25],
      [undefined, 12],
      [undefined, 6],
      ["6", 9],
      ["6", 4],
      ["6", 2],
    ]);
  } finally {
    viewer.dispose();
  }
}, 20_000);

test("a stalled load grows its pages back to full size after the link recovers", async () => {
  const asked: number[] = [];
  let elapsed = 0;
  let stalls = 0;
  let pages = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot") {
        const { limit = 50, pageCursor } = message.payload;
        asked.push(limit);
        // A later page stalls for seven deadlines in a row.
        if (pageCursor !== undefined && stalls < 7) {
          stalls += 1;
          elapsed += 5_000;
          return Promise.reject(new DOMException("late", "TimeoutError"));
        }
        elapsed += 10;
        pages += 1;
        const done = (pages > 1 && limit === 200) || pages > 40;
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          rows: [{ ...checking, workId: `w${pages}` }],
          page: {
            ...snapshot.page,
            hasMore: !done,
            nextCursor: done ? null : String(pages),
          },
        });
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }),
    new ServerClock(() => elapsed),
  );
  try {
    viewer.setActive(true);
    const state = await until(viewer, ({ phase }) => phase === "live");
    expect(state.view?.rows.size).toBe(pages);
    expect(stalls).toBe(7);
    expect(asked).toEqual([
      200, 200, 100, 50, 25, 12, 6, 3, 1, 2, 4, 8, 16, 32, 64, 128, 200,
    ]);
  } finally {
    viewer.dispose();
  }
});
