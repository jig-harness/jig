/**
 * A launch keeps what started the tick that launched it: its record is
 * stamped when first written, and its outcome row carries that value, not
 * the tick that later observed its end.
 */
import { afterEach, expect, it } from "bun:test";
import { readRecord, readEnded, recordExit } from "../lib/launches.ts";
import { logEnded } from "../lib/log-ended.ts";
import { readRows } from "../lib/log.ts";
import { takeTickStarter } from "../lib/tick-starter.ts";
import { earlierRecord, dispatchState } from "./launch-fixtures.ts";
import { world, type World } from "./fixtures.ts";

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
  // The next test's records name no starter.
  takeTickStarter({});
});

it("carries the wake's value, not the sweep's that saw it end, in the launch's outcome row", async () => {
  const w = world();
  current = w;
  const root = dispatchState(w);
  // A tick jig send's wake started launches the pickup.
  expect(takeTickStarter({ JIG_STARTED_BY: "wake:send" })).toBe("wake:send");
  earlierRecord(w, {
    id: "woken-pickup",
    account: "a",
    action: "pickup",
    pr: null,
    item: "#12",
  });
  expect(readRecord("woken-pickup", root)?.startedBy).toBe("wake:send");
  // A later sweep sees it end and logs it.
  expect(takeTickStarter({ JIG_STARTED_BY: "timer" })).toBe("sweep");
  recordExit(
    "woken-pickup",
    { at: "2026-11-01T12:00:00.000Z", code: 0, signal: null },
    root,
  );
  const ended = readEnded("woken-pickup", root);
  if (ended === null) throw new TypeError("missing fixture launch");
  expect(
    await logEnded([ended], {
      all: [ended],
      drives: [],
      merged: async () => null,
      nowIso: "2026-11-01T12:01:00.000Z",
      root,
    }),
  ).toEqual([]);
  expect(readRows(undefined, undefined, root)).toMatchObject([
    { kind: "ended", record: "woken-pickup", startedBy: "wake:send" },
  ]);
  // The record's rewrite at its end keeps the launching tick's value.
  expect(readRecord("woken-pickup", root)?.startedBy).toBe("wake:send");
});

it("names no starter on a record a tick with none wrote", () => {
  const w = world();
  current = w;
  takeTickStarter({});
  earlierRecord(w, { id: "unsaid", account: "a" });
  expect(readRecord("unsaid", dispatchState(w))?.startedBy).toBeUndefined();
});
