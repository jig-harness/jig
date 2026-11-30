import { describe, expect, it } from "bun:test";
import type { LocalView } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { busyLoad, line } from "../fixture-line.ts";
import { ageOf, localSources } from "./local-view.ts";

/** A local view read `secondsAgo` before `nowMs`, its memory at 64%, one run alive and one gone. */
function view(nowMs: number, secondsAgo: number): LocalView {
  const readAt = new Date(nowMs - secondsAgo * 1000).toISOString();
  return {
    version: 1,
    readAt,
    intervalMs: 30_000,
    load: {
      readAt,
      factor: 0.64,
      binds: "memory",
      gauges: busyLoad().gauges,
    },
    runs: [
      {
        id: "20261103T164000Z-aaaaaaaa",
        repo: "example-org/example-repo",
        target: "PR #7",
        action: "rearm",
        processes: "alive",
        why: null,
        readAt,
      },
      {
        id: "20261103T164100Z-bbbbbbbb",
        repo: "example-org/example-repo",
        target: "#12",
        action: "pickup",
        processes: "gone",
        why: "process 4242 is gone",
        readAt,
      },
    ],
    sessions: [],
    wakes: [],
    woke: {},
  };
}

describe("the load's two sources", () => {
  it("shows the local view beside the last tick's record, each with its age", () => {
    const tick = line({ load: busyLoad() });
    const nowMs = Date.parse(tick.finishedAt) + 4 * 60_000;
    const sources = localSources(tick, view(nowMs, 12), nowMs);
    expect(sources?.rows).toEqual([
      { source: "Last tick", figure: "82% · memory binds", age: "4 min ago" },
      { source: "Local view", figure: "64% · memory binds", age: "12 s ago" },
    ]);
    expect(sources?.runs).toBe("2 runs: 1 alive, 1 gone");
    expect(sources?.gone).toEqual([
      {
        key: "20261103T164100Z-bbbbbbbb",
        text: "example-org/example-repo #12 (pickup): gone, process 4242 is gone",
      },
    ]);
  });

  it("shows nothing of its own before the local loop wrote a view, and says when the gauges did not read", () => {
    const tick = line({});
    const nowMs = Date.parse(tick.finishedAt);
    expect(localSources(tick, null, nowMs)).toBeNull();
    const unread = view(nowMs, 0);
    unread.load = { readAt: unread.readAt, unread: "no /proc" };
    unread.runs = [];
    const sources = localSources(null, unread, nowMs);
    expect(sources?.rows).toEqual([
      {
        source: "Local view",
        figure: "gauges not read: no /proc",
        age: "0 s ago",
      },
    ]);
    expect(sources?.runs).toBe("No recorded run");
  });

  it("says an age in seconds under a minute, and in the page's minutes past it", () => {
    expect(ageOf(0, 59_999)).toBe("59 s ago");
    expect(ageOf(0, 61_000)).toBe("1 min ago");
    expect(ageOf(0, 2 * 3_600_000)).toBe("2 h ago");
  });
});
