/**
 * dispatch: what the hub's copy of an open pull request gives the tick
 * beside the repository's query (`hub-forge-facts.ts`): its changed files
 * only where the copy listed them whole at the head and base it holds
 * (`servedFiles`), and its unresolved thread count as the copy's query
 * listing carries it (`servedThreads`).
 */
import { describe, expect, it } from "bun:test";
import { servedFiles, servedThreads } from "../lib/hub-forge-facts.ts";
import type { HubHeld } from "../lib/hub-tick.ts";

const HEAD = "a".repeat(40);
const AT = { head: HEAD, baseRef: "main", baseHead: "c".repeat(40) };

/** PR #`number`'s copy at `AT`, its `files` fact `files` (none for undefined). */
function copy(number: number, files?: unknown): HubHeld {
  const held = (value: unknown) => ({ value, confirmedAt: 1 });
  return {
    target: `pull:${number}`,
    open: true,
    confirmedAt: 1,
    facts: {
      head: held(AT.head),
      baseRef: held(AT.baseRef),
      baseHead: held(AT.baseHead),
      ...(files === undefined ? {} : { files: held(files) }),
    },
  };
}

describe("servedFiles", () => {
  it("gives a listing the copy holds whole at the head and base it holds, and no other", () => {
    const names = ["src/a.ts", "src/old-a.ts"];
    const served = servedFiles(
      new Map([
        [1, copy(1, { ...AT, names, complete: true })],
        [2, copy(2, { ...AT, head: "b".repeat(40), names, complete: true })],
        [3, copy(3, { ...AT, names, complete: false })],
        [4, copy(4, { ...AT, names: ["src/a.ts", 7], complete: true })],
        [5, copy(5)],
        [6, copy(6, { ...AT, baseRef: "release", names, complete: true })],
        [7, copy(7, { ...AT, baseHead: HEAD, names, complete: true })],
        [8, copy(8, { head: HEAD, names, complete: true })],
      ]),
    );
    expect([...served]).toEqual([[1, names]]);
  });
});

describe("servedThreads", () => {
  it("gives each listed pull request's unresolved thread count", () => {
    expect([
      ...servedThreads([
        { number: 1, unresolvedThreads: 2 },
        { number: 2 },
        { number: 3, unresolvedThreads: 0 },
      ]),
    ]).toEqual([
      [1, 2],
      [3, 0],
    ]);
  });
});
