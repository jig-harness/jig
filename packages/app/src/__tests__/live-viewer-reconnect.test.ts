// Scope: how Relay follows a Hub that is busy, starts its feed over or refuses
// its session, and which rows it calls current meanwhile.
import { expect, test } from "bun:test";
import { LiveViewer, type LiveState } from "../live-viewer.ts";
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
  expect(busy.problem).toContain("The Hub is busy");
  expect([busy.current, busy.view?.rows.size]).toEqual([false, 1]);
  const again = await until(viewer, (state) => state.phase === "live");
  expect([again.current, again.problem]).toEqual([true, undefined]);
  expect(new Set(cursors)).toEqual(new Set([snapshot.cursor]));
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
  await until(viewer, ({ view }) => (view?.streamSeq ?? 0) > from + 3, 1_000);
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
