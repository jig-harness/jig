// Scope: how Relay follows a Hub that has no feeds, is busy, starts its feed
// over or refuses its session, and which rows it calls current meanwhile.
import { expect, test } from "bun:test";
import { LiveViewer, type LiveState } from "../live-viewer.ts";
import { heartbeat, hello, ready, scope, snapshot } from "./fixtures.ts";
import { fixture, pending, respond, until } from "./live-viewer-fixture.ts";

test("a Hub without feeds shows its plain list until the feeds are there", async () => {
  let serves = false;
  let items = [{ ...ready, title: "First title" }];
  const asked: string[] = [];
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      asked.push(message.kind);
      if (message.kind === "viewer.hello")
        return respond(message, "viewer.hello", hello);
      if (message.kind === "work.list") {
        expect(message.payload).toEqual({ limit: 50 });
        return respond(message, "work.list", {
          ...scope,
          items,
          page: { ...snapshot.page, totalEstimate: 70 },
        });
      }
      if (!serves)
        return respond(
          message,
          "error",
          { code: "not-found", message: "Not found.", retryMs: null },
          404,
        );
      return message.kind === "viewer.snapshot"
        ? respond(message, "viewer.snapshot", snapshot)
        : message.kind === "viewer.changes" && message.payload.waitMs
          ? pending(signal)
          : respond(message, "viewer.batch", heartbeat);
    }),
  );
  viewer.setActive(true);
  const listed = await until(viewer, (state) => state.phase === "live");
  expect(listed.view?.listed).toBe(70);
  expect(listed.problem).toBeUndefined();
  expect([...(listed.view?.rows.values() ?? [])]).toEqual(items);
  expect(asked).toEqual(["viewer.hello", "viewer.snapshot", "work.list"]);

  // The page that comes back asks again, and then follows the feed.
  viewer.setActive(false);
  items = [];
  serves = true;
  viewer.setActive(true);
  const followed = await until(
    viewer,
    (state) => state.phase === "live" && state.view?.listed === undefined,
  );
  expect(followed.view?.rows.get(ready.workId)?.title).toBe(ready.title);
  viewer.dispose();
});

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
