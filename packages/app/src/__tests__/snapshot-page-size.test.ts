import { expect, test } from "bun:test";
import { ViewerError } from "../protocol.ts";
import { pageFailure, type SnapshotLoad } from "../viewer-rules.ts";

/** The sizes one page is asked for with until the load gives up. */
function sizes(error: unknown, cursor: string | undefined) {
  const load: SnapshotLoad = {
    views: ["work"],
    authority: {} as SnapshotLoad["authority"],
    signal: new AbortController().signal,
    resumable: true,
    size: 200,
    waits: 0,
  };
  const asked = [load.size];
  while (pageFailure(error, load, cursor) === "smaller") {
    load.size = Math.floor(load.size / 2);
    asked.push(load.size);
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
