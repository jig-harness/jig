// Scope: how Relay follows a Hub that is busy, starts its feed over or refuses
// its session, and which rows it calls current meanwhile.
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { LiveViewer, type LiveState } from "../live-viewer.ts";
import { until as settled } from "./dom.ts";
import { heartbeat, hello, ready, snapshot } from "./fixtures.ts";
import { fixture, pending, respond, until } from "./live-viewer-fixture.ts";

test("a Hub that starts its feed over is asked at once, with the old rows still there", async () => {
  let snapshots = 0;
  const states: LiveState[] = [];
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot") {
        snapshots += 1;
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          rows: [{ ...ready, title: `Snapshot ${snapshots}` }],
        });
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (!message.payload.waitMs)
        return respond(message, "viewer.batch", heartbeat);
      return snapshots === 1
        ? respond(message, "viewer.batch", { ...heartbeat, reset: true })
        : pending(signal);
    }),
  );
  viewer.subscribe((state) => states.push(state));
  viewer.setActive(true);
  const title = (state: LiveState) => state.view?.rows.get(ready.workId)?.title;
  await until(
    viewer,
    (state) => state.phase === "live" && title(state) === "Snapshot 2",
  );
  viewer.dispose();
  const old = states.filter(
    (state) => !state.current && title(state) === "Snapshot 1",
  );
  expect(old.length).toBeGreaterThan(0);
  expect(states.map(({ phase }) => phase)).not.toContain("offline");
  expect(states.find(({ current }) => current)?.confirmedAtMs).toBeNumber();
});

test("a Hub that starts over before Relay has caught up is given a pause", async () => {
  let snapshots = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot") {
        snapshots += 1;
        // Ends the test, not the run, when Relay asks without a pause.
        return snapshots > 5
          ? pending(signal)
          : respond(message, "viewer.snapshot", snapshot);
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      return message.payload.cursor === snapshot.cursor
        ? respond(message, "viewer.batch", {
            ...heartbeat,
            cursor: "feed-later",
            streamSeq: heartbeat.streamSeq + 1,
            updates: [{ ...ready, title: `Changed ${snapshots}` }],
          })
        : respond(message, "viewer.batch", {
            ...heartbeat,
            cursor: "feed-later",
            reset: true,
          });
    }),
  );
  viewer.setActive(true);
  await until(viewer, (state) => state.phase === "offline");
  expect(snapshots).toBe(2);
  viewer.dispose();
});

test("rows are not called current before the changes since their snapshot came", async () => {
  const states: LiveState[] = [];
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      return message.kind === "viewer.snapshot"
        ? respond(message, "viewer.snapshot", snapshot)
        : message.kind === "viewer.changes" && message.payload.waitMs
          ? pending(signal)
          : respond(message, "viewer.batch", heartbeat);
    }),
  );
  viewer.subscribe((state) => states.push(state));
  viewer.setActive(true);
  await until(viewer, (state) => state.phase === "live");
  viewer.dispose();
  const early = states.filter(
    ({ view, phase }) => view && phase === "catching-up",
  );
  expect(early.length).toBeGreaterThan(0);
  for (const { current, confirmedAtMs } of early)
    expect([current, typeof confirmedAtMs]).toEqual([false, "number"]);
});

test("a busy Hub is called busy, and its feed goes on from the same cursor", async () => {
  let refusals = 0;
  const cursors: string[] = [];
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      cursors.push(message.payload.cursor);
      if (!message.payload.waitMs)
        return respond(message, "viewer.batch", heartbeat);
      refusals += 1;
      return refusals === 1
        ? respond(
            message,
            "error",
            { code: "hub-busy", reason: "The lane is full", retryMs: 20 },
            503,
          )
        : pending(signal);
    }),
  );
  viewer.setActive(true);
  const busy = await until(viewer, (state) => state.phase === "busy");
  expect(busy.problem).toContain("Jig is busy");
  expect([busy.current, busy.view?.rows.size]).toEqual([false, 1]);
  const again = await until(viewer, (state) => state.phase === "live");
  expect([again.current, again.problem]).toEqual([true, undefined]);
  expect(new Set(cursors)).toEqual(new Set([snapshot.cursor]));
  viewer.dispose();
});

test("a paused Hub is said to try again only while it does", async () => {
  const pausedSinceMs = Date.UTC(2026, 0, 2, 3, 4);
  const asked = (pauseNeeds?: string) => ({
    code: "recovery-paused",
    reason: "Paused",
    retryMs: 20,
    ...(pauseNeeds && {
      details: { pausedSinceMs, pausedBy: "storage-error", pauseNeeds },
    }),
  });
  const needs = [
    undefined,
    "nothing",
    "room",
    "repair",
    "restart",
    "unheard-of",
  ];
  let refusals = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (!message.payload.waitMs)
        return respond(message, "viewer.batch", heartbeat);
      return refusals < needs.length
        ? respond(message, "error", asked(needs[refusals++]), 503)
        : pending(signal);
    }),
  );
  const said: LiveState[] = [];
  viewer.subscribe((state) => {
    if (state.phase === "busy" && state.problem !== said.at(-1)?.problem)
      said.push(state);
  });
  viewer.setActive(true);
  await until(
    viewer,
    (state) => state.phase === "live" && refusals === needs.length,
    10_000,
  );
  expect(said.map(({ pause }) => pause?.needs)).toEqual([
    undefined,
    undefined,
    "room",
    "repair",
    "restart",
  ]);
  const [unsaid, itself, room, repair, restart] = said.map(
    ({ problem }) => problem,
  );
  // A Hub of an earlier release stays paused until somebody restarts it.
  expect(unsaid).toContain("Jig is paused or recovering.");
  expect(itself).toContain("Trying again automatically");
  expect(room).toContain("since 2026-01-02 03:04");
  expect(room).toContain("Free space there. Jig then goes on by itself.");
  expect(repair).toContain("For more than an hour");
  expect(repair).toContain("(storage-error)");
  expect(repair).toContain("repair that. Jig then goes on by itself.");
  expect(restart).toContain("(storage-error)");
  expect(restart).toContain("read its log and restart it");
  expect(`${unsaid}${room}${repair}${restart}`).not.toContain("automatically");
  expect(viewer.state.pause).toBeUndefined();
  viewer.dispose();
});

test("a session that the Hub refuses again and again is not opened without a pause", async () => {
  let hellos = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello") {
        hellos += 1;
        return respond(message, "viewer.hello", hello);
      }
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind === "viewer.changes" && message.payload.waitMs)
        return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }),
  );
  viewer.setActive(true);
  await until(viewer, (state) => state.phase === "live");
  viewer.reauthenticate();
  await until(viewer, (state) => state.phase === "live");
  expect(hellos).toBe(2);
  viewer.reauthenticate();
  expect(viewer.state.phase).toBe("connecting");
  await Bun.sleep(50);
  expect(hellos).toBe(2);
  viewer.dispose();
});

test("a Hub that always has something new is live with its first whole answer", async () => {
  let seq = snapshot.streamSeq;
  let slowMs = 0;
  const viewer = new LiveViewer(
    fixture(async (message) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      seq += 1;
      await Bun.sleep(5);
      return respond(message, "viewer.batch", {
        ...heartbeat,
        streamSeq: seq,
        cursor: `feed-${seq}`,
        // What the Hub had this long ago says little of what it has now.
        serverTimeMs: hello.serverTimeMs - slowMs,
        updates: [{ ...ready, evidenceRevision: seq }],
      });
    }),
  );
  viewer.setActive(true);
  const state = await until(viewer, ({ phase }) => phase === "live", 1_000);
  expect(state.current).toBe(true);
  expect(state.view?.streamSeq).toBeGreaterThan(snapshot.streamSeq);
  viewer.setActive(false);
  slowMs = 60_000;
  viewer.setActive(true);
  const from = seq;
  await until(viewer, ({ view }) => (view?.streamSeq ?? 0) > from + 2);
  expect(viewer.state.phase).toBe("catching-up");
  viewer.dispose();
});

test("an old answer without a change does not make the page live", async () => {
  let asked = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      asked += 1;
      const lateMs = asked < 3 ? 60_000 : 0;
      return respond(message, "viewer.batch", {
        ...heartbeat,
        serverTimeMs: hello.serverTimeMs - lateMs,
      });
    }),
  );
  viewer.setActive(true);
  await until(viewer, (state) => state.phase === "live");
  viewer.dispose();
  expect(asked).toBe(3);
});

test("an old answer ends Live in an open session, and confirms nothing", async () => {
  let seq = snapshot.streamSeq;
  let lateMs = 0;
  let writes = 0;
  const from = Date.now();
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", {
          ...hello,
          csrfToken: "c".repeat(43),
        });
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind !== "viewer.changes") {
        writes += 1;
        throw new Error("Unexpected call");
      }
      if (seq > snapshot.streamSeq + 3 && message.payload.waitMs)
        return pending(signal);
      // The first answer is fresh; two old ones follow it, then a fresh one.
      seq += 1;
      lateMs =
        seq === snapshot.streamSeq + 2 || seq === snapshot.streamSeq + 3
          ? 60_000
          : 0;
      return respond(message, "viewer.batch", {
        ...heartbeat,
        streamSeq: seq,
        cursor: `feed-${seq}`,
        serverTimeMs: hello.serverTimeMs + (Date.now() - from) - lateMs,
        updates: [{ ...ready, evidenceRevision: seq }],
      });
    }),
  );
  const at = (after: number) =>
    until(viewer, ({ view }) => view?.streamSeq === snapshot.streamSeq + after);
  try {
    viewer.setActive(true);
    const live = await at(1);
    expect([live.phase, live.current]).toEqual(["live", true]);
    for (const step of [2, 3]) {
      const old = await at(step);
      expect([old.phase, old.current]).toEqual(["catching-up", false]);
      expect(old.confirmedAtMs).toBe(live.confirmedAtMs);
      // No button writes on rows like these.
      const { signal } = new AbortController();
      await expect(
        viewer.change("work.retry", { workId: ready.workId } as never, signal),
      ).rejects.toThrow("offline");
    }
    expect(writes).toBe(0);
    const again = await at(4);
    expect([again.phase, again.current]).toEqual(["live", true]);
    expect(again.confirmedAtMs).toBeGreaterThan(live.confirmedAtMs ?? 0);
  } finally {
    viewer.dispose();
  }
});

test("rows are confirmed as of when the Hub made them, not when they came", async () => {
  const lateMs = 6_000;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          serverTimeMs: hello.serverTimeMs - 60_000,
        });
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      if (message.payload.waitMs) return pending(signal);
      return respond(message, "viewer.batch", {
        ...heartbeat,
        serverTimeMs: hello.serverTimeMs - lateMs,
      });
    }),
  );
  const seen: LiveState[] = [];
  viewer.subscribe((state) => seen.push(state));
  const from = Date.now();
  viewer.setActive(true);
  const live = await until(viewer, ({ phase }) => phase === "live");
  viewer.dispose();
  const first = seen.find(({ view }) => view)?.confirmedAtMs ?? from;
  expect(from - first).toBeGreaterThan(50_000);
  const age = Date.now() - (live.confirmedAtMs ?? 0);
  expect(age).toBeGreaterThanOrEqual(lateMs - 5);
  expect(age).toBeLessThan(10_000);
});

for (const [who, principalId, title] of [
  ["the same person", hello.principalId, ready.title],
  ["another person", "someone-else", "Their work"],
] as const)
  test(`a live page that reconnects shows no rows until hello names ${who}`, async () => {
    const { promise: answered, resolve: answer } =
      Promise.withResolvers<void>();
    let hellos = 0;
    const viewer = new LiveViewer(
      fixture(async (message, signal) => {
        if (message.kind === "viewer.hello") {
          hellos += 1;
          if (hellos === 1) return respond(message, "viewer.hello", hello);
          await answered;
          return respond(message, "viewer.hello", { ...hello, principalId });
        }
        if (message.kind === "viewer.snapshot")
          return respond(message, "viewer.snapshot", {
            ...snapshot,
            rows: [hellos === 1 ? ready : { ...ready, title }],
          });
        if (message.kind === "viewer.changes" && message.payload.waitMs)
          return pending(signal);
        return respond(message, "viewer.batch", heartbeat);
      }),
    );
    try {
      viewer.setActive(true);
      const live = await until(viewer, ({ phase }) => phase === "live");
      expect(live.kept).toBe(false);
      viewer.setActive(false);

      const titles: (string | undefined)[] = [];
      viewer.setActive(true);
      viewer.subscribe(({ view }) => {
        if (view) titles.push(view.rows.get(ready.workId)?.title);
      });
      await settled(() => hellos === 2);
      expect(titles).toEqual([]);
      expect(viewer.state.withheld).toBe(true);
      expect(viewer.state.confirmedAtMs).toBeUndefined();

      answer();
      await until(viewer, ({ phase }) => phase === "live");
      expect(new Set(titles)).toEqual(new Set([title]));
    } finally {
      viewer.dispose();
    }
  });

test("a page the person comes back to does not sit out the wait after a failure", async () => {
  let down = true;
  let hellos = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello") {
        hellos += 1;
        return down
          ? Promise.reject(new TypeError("Hub away"))
          : respond(message, "viewer.hello", hello);
      }
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", snapshot);
      if (message.kind === "viewer.changes" && message.payload.waitMs)
        return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }),
  );
  viewer.setActive(true);
  // The third failure is followed by one to two seconds of waiting.
  await until(viewer, () => hellos === 3 && viewer.state.phase === "offline");
  down = false;
  const at = performance.now();
  viewer.setActive(true);
  await until(viewer, (state) => state.phase === "live");
  expect(performance.now() - at).toBeLessThan(800);
  viewer.dispose();
});

test("a wait the Hub asked for is kept, whatever the person does", async () => {
  let hellos = 0;
  const viewer = new LiveViewer(
    fixture((message) => {
      hellos += 1;
      return respond(
        message,
        "error",
        { code: "rate-limited", reason: "Wait.", retryMs: 60_000 },
        429,
      );
    }),
  );
  viewer.setActive(true);
  await until(viewer, (state) => state.phase === "busy");
  viewer.setActive(true);
  await Bun.sleep(700);
  expect(hellos).toBe(1);
  viewer.dispose();
});

test("a person who comes back cuts short the wait in the middle of a snapshot", async () => {
  let refusals = 0;
  let down = true;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot") {
        const page = { ...snapshot.page, hasMore: true, nextCursor: "two" };
        if (message.payload.pageCursor === undefined)
          return respond(message, "viewer.snapshot", { ...snapshot, page });
        if (!down)
          return respond(message, "viewer.snapshot", { ...snapshot, rows: [] });
        refusals += 1;
        const busy = { code: "hub-busy", reason: "Busy" };
        return respond(message, "error", busy, 503);
      }
      if (message.kind === "viewer.changes" && message.payload.waitMs)
        return pending(signal);
      return respond(message, "viewer.batch", heartbeat);
    }),
  );
  viewer.setActive(true);
  await until(viewer, () => refusals === 3 && viewer.state.phase === "busy");
  down = false;
  const at = performance.now();
  viewer.setActive(true);
  await until(viewer, (state) => state.phase === "live");
  expect(performance.now() - at).toBeLessThan(800);
  viewer.dispose();
});

test("a page locked in the middle of a load says how the connection is, then and after", async () => {
  let down = false;
  const viewer = new LiveViewer(
    fixture((message) => {
      if (down) return Promise.reject(new TypeError("Hub away"));
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "viewer.snapshot" && !message.payload.pageCursor)
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          page: { ...snapshot.page, hasMore: true, nextCursor: "two" },
        });
      const busy = { code: "hub-busy", reason: "Busy", retryMs: 60_000 };
      return respond(message, "error", busy, 503);
    }),
  );
  const seen: LiveState[] = [];
  try {
    viewer.setActive(true);
    await until(viewer, ({ phase }) => phase === "busy");
    viewer.setActive(false);
    viewer.subscribe((state) => seen.push(state));
    // The wait that the lock cut short must not go on with the load.
    await Bun.sleep(20);
    expect(seen.map(({ phase }) => phase)).toEqual(["offline"]);
    down = true;
    viewer.setActive(true);
    const back = await until(viewer, ({ problem }) => problem !== undefined);
    expect(["offline", "busy"]).toContain(back.phase);
    expect(seen.map(({ phase }) => phase)).not.toContain("catching-up");
  } finally {
    viewer.dispose();
  }
});

/** A Hub whose clock goes on with the device's, sleep and all. `answer` plays
 * the feed; what it does not answer hangs. */
function followed(
  answer: (asked: {
    readonly nth: number;
    readonly waitMs: number;
    readonly reply: (more?: object) => Response;
  }) => Promise<Response> | Response | undefined,
) {
  let from = Date.now();
  const hubNow = () => hello.serverTimeMs + (Date.now() - from);
  let nth = 0;
  let hellos = 0;
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello") {
        hellos += 1;
        return respond(message, "viewer.hello", {
          ...hello,
          csrfToken: "c".repeat(43),
          serverTimeMs: hubNow(),
        });
      }
      if (message.kind === "viewer.snapshot")
        return respond(message, "viewer.snapshot", {
          ...snapshot,
          serverTimeMs: hubNow(),
        });
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      nth += 1;
      const reply = (more: object = {}) =>
        respond(message, "viewer.batch", {
          ...heartbeat,
          serverTimeMs: hubNow(),
          ...more,
        });
      const waitMs = message.payload.waitMs ?? 0;
      return answer({ nth, waitMs, reply }) ?? pending(signal);
    }),
  );
  /** Puts the device's clock forward, and not the Hub's. */
  const putForward = (ms: number) => {
    setSystemTime(Date.now() + ms);
    from += ms;
  };
  return { viewer, hubNow, putForward, hellos: () => hellos };
}

for (const made of ["before", "after"])
  test(`an answer to a question from before a sleep, made ${made} it, confirms nothing`, async () => {
    const answer = Promise.withResolvers<void>();
    const asleepMs = 180_000;
    let asked = false;
    const { viewer, hubNow } = followed(({ nth, waitMs, reply }) => {
      if (!waitMs) return reply();
      if (asked) return undefined;
      asked = true;
      const serverTimeMs = hubNow();
      return answer.promise.then(() =>
        reply({
          cursor: "slept",
          streamSeq: heartbeat.streamSeq + nth,
          updates: [{ ...ready, title: "Slept" }],
          ...(made === "before" ? { serverTimeMs } : {}),
        }),
      );
    });
    try {
      viewer.setActive(true);
      const live = await until(viewer, ({ phase }) => phase === "live");
      await settled(() => asked);
      // The device's clock counts the sleep, and the page's own does not. No
      // timer has noticed yet: the answer is there first.
      setSystemTime(Date.now() + asleepMs);
      answer.resolve();
      const slept = await until(viewer, ({ view }) => view?.cursor === "slept");
      expect([slept.phase, slept.current]).toEqual(["catching-up", false]);
      expect(slept.confirmedAtMs).toBe(live.confirmedAtMs);
      // The next question is from after the sleep, so its answer counts.
      const again = await until(viewer, ({ phase }) => phase === "live");
      expect(again.confirmedAtMs).toBeGreaterThan(
        (live.confirmedAtMs ?? 0) + asleepMs - 1_000,
      );
    } finally {
      setSystemTime();
      viewer.dispose();
    }
  });

test("a slow answer is old by itself, and the quick one after it is live", async () => {
  const phases: string[] = [];
  const tick = performance.now.bind(performance);
  let slowMs = 0;
  const { viewer, hellos } = followed(({ nth, waitMs, reply }) => {
    if (waitMs) return undefined;
    if (nth === 1) {
      // Twelve seconds pass on both clocks, and the Hub stamps at their end.
      slowMs = 12_000;
      setSystemTime(Date.now() + slowMs);
    }
    return reply({
      cursor: `answer-${nth}`,
      streamSeq: heartbeat.streamSeq + nth,
      updates: [{ ...ready, evidenceRevision: 9 + nth }],
    });
  });
  performance.now = () => tick() + slowMs;
  viewer.subscribe(({ view, phase }) => {
    if (view?.cursor.startsWith("answer-"))
      phases.push(`${view.cursor} ${phase}`);
  });
  try {
    viewer.setActive(true);
    await until(viewer, ({ phase }) => phase === "live");
    expect(phases[0]).toBe("answer-1 catching-up");
    expect(viewer.state.view?.cursor).toBe("answer-2");
    expect(hellos()).toBe(2);
  } finally {
    performance.now = tick;
    setSystemTime();
    viewer.dispose();
  }
});

test("a device clock put forward does not leave the page behind for the session", async () => {
  let asked = false;
  const jump = Promise.withResolvers<void>();
  const { viewer, putForward } = followed(({ waitMs, reply }) => {
    if (!waitMs) return reply();
    if (asked) return undefined;
    asked = true;
    return jump.promise.then(() => reply());
  });
  try {
    viewer.setActive(true);
    await until(viewer, ({ phase }) => phase === "live");
    await settled(() => asked);
    putForward(3_600_000);
    jump.resolve();
    await until(viewer, ({ phase }) => phase !== "live");
    await until(viewer, ({ phase }) => phase === "live");
  } finally {
    setSystemTime();
    viewer.dispose();
  }
});

test("consecutive old replies reuse the calibrated grant", async () => {
  const { viewer, hellos } = followed(({ nth, reply }) =>
    reply({
      cursor: `old-${nth}`,
      streamSeq: heartbeat.streamSeq + nth,
      serverTimeMs: hello.serverTimeMs - 60_000,
      updates: [{ ...ready, evidenceRevision: 9 + nth }],
    }),
  );
  try {
    viewer.setActive(true);
    const old = await until(viewer, (state) => state.view?.cursor === "old-3");
    expect(old.phase).toBe("catching-up");
    expect(hellos()).toBe(2);
  } finally {
    viewer.dispose();
  }
});

test("a silent feed stops confirming rows at the 18-second deadline and retries", async () => {
  const deadline = spyOn(AbortSignal, "timeout");
  const { viewer } = followed(({ nth, reply }) =>
    nth === 2
      ? undefined
      : reply({ cursor: `fresh-${nth}`, streamSeq: heartbeat.streamSeq + nth }),
  );
  try {
    viewer.setActive(true);
    const live = await until(viewer, (state) => state.phase === "live");
    const stale = await until(
      viewer,
      (state) => state.phase !== "live",
      18_750,
    );
    expect(deadline).toHaveBeenCalledWith(18_000);
    expect(stale.current).toBe(false);
    expect(stale.confirmedAtMs).toBe(live.confirmedAtMs);
    await expect(
      viewer.change(
        "work.retry",
        { workId: ready.workId } as never,
        new AbortController().signal,
      ),
    ).rejects.toThrow("offline");
    const recovered = await until(viewer, (state) => state.phase === "live");
    expect(recovered.view?.cursor).toBe("fresh-3");
  } finally {
    viewer.dispose();
    deadline.mockRestore();
  }
}, 24_000);

test("a Hub taking six seconds to answer makes and keeps the feed live", async () => {
  const phases: string[] = [];
  const { viewer, hellos } = followed(({ nth, waitMs, reply }) => {
    if (nth > 3) return undefined;
    // The third response follows its full hold when there is no news.
    return Bun.sleep(6_000 + (nth === 3 ? waitMs : 0)).then(() =>
      reply({ cursor: `slow-${nth}`, streamSeq: heartbeat.streamSeq + nth }),
    );
  });
  const unsubscribe = viewer.subscribe(({ phase }) => phases.push(phase));
  try {
    viewer.setActive(true);
    await until(viewer, ({ phase }) => phase === "live", 7_000);
    phases.length = 0;
    const third = await until(
      viewer,
      ({ view }) => view?.cursor === "slow-3",
      23_000,
    );
    expect(third.current).toBe(true);
    expect(phases).toEqual(["live", "live"]);
    expect(hellos()).toBe(1);
  } finally {
    unsubscribe();
    viewer.dispose();
  }
}, 33_000);

test("a quiet Work page makes at most 125 feed requests in 20 minutes", async () => {
  const duration = 20 * 60_000;
  const wallStart = Date.now();
  const mark = performance.now.bind(performance);
  const started = mark();
  let elapsed = 0;
  let polls = 0;
  const phases: string[] = [];
  const { viewer, hellos } = followed(({ waitMs, reply }) => {
    if (!waitMs) return reply();
    if (elapsed >= duration) return undefined;
    polls += 1;
    // The quiet Hub advances both clocks by its requested hold before replying.
    elapsed += waitMs;
    setSystemTime(Math.floor(wallStart + elapsed + (mark() - started)));
    return reply();
  });
  performance.now = () => mark() + elapsed;
  const unsubscribe = viewer.subscribe(({ phase }) => phases.push(phase));
  try {
    viewer.setActive(true);
    await until(
      viewer,
      (state) => elapsed >= duration && state.phase === "live",
    );
    expect(polls).toBeLessThanOrEqual(125);
    expect(phases.slice(phases.indexOf("live"))).toEqual(
      Array(polls + 1).fill("live"),
    );
    expect(hellos()).toBe(1);
  } finally {
    unsubscribe();
    viewer.dispose();
    performance.now = mark;
    setSystemTime();
  }
});
