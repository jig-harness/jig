// A full lane refuses at once, unless the Hub is waiting for its own disk.
import { expect, test } from "bun:test";
import { Socket } from "node:net";
import { withinRequestDeadline } from "../../packages/hub/src/server/deadline.ts";
import { createLanes } from "../../packages/hub/src/server/lanes.ts";

const open = () => new AbortController().signal;

test("a full lane refuses at once while the Hub writes nothing", async () => {
  const { execution } = createLanes({ webhooks: 1 });
  const leave = await execution("webhooks", open());
  await expect(execution("webhooks", open())).rejects.toThrow("lane is full");
  leave();
  (await execution("webhooks", open()))();
});

test("while the Hub writes, a full lane serves its line in arrival order", async () => {
  let writing = true;
  const { execution } = createLanes({ webhooks: 1 }, () => writing);
  const order: number[] = [];
  const leave = await execution("webhooks", open());
  const visit = async (visitor: number) => {
    const done = await execution("webhooks", open());
    order.push(visitor);
    await Bun.sleep(1);
    done();
  };
  const first = visit(1);
  // The write ends, but whoever comes behind the line still joins it.
  writing = false;
  const second = visit(2);
  await Bun.sleep(5);
  expect(order).toEqual([]);
  leave();
  await Promise.all([first, second]);
  expect(order).toEqual([1, 2]);
  // Every place came back, and no more than one.
  const again = await execution("webhooks", open());
  await expect(execution("webhooks", open())).rejects.toThrow("lane is full");
  again();
});

test("a request leaves the line at its deadline and takes no place with it", async () => {
  const { execution } = createLanes({ ack: 1 }, () => true);
  const leave = await execution("ack", open());
  const deadline = new AbortController();
  const late = expect(execution("ack", deadline.signal)).rejects.toThrow(
    "too late",
  );
  const next = execution("ack", open());
  deadline.abort(new Error("too late"));
  await late;
  leave();
  (await next)();
  (await execution("ack", open()))();
});

test("a line has an end, by what its bodies hold", async () => {
  const { execution } = createLanes({ webhooks: 1 }, () => true);
  const MIB = 1024 * 1024;
  const leave = await execution("webhooks", open());
  const line = [
    execution("webhooks", open(), 20 * MIB),
    execution("webhooks", open(), 11 * MIB),
  ];
  await expect(execution("webhooks", open(), MIB)).rejects.toThrow(
    "lane is full",
  );
  // Small deliveries of a long hang still fit.
  line.push(
    ...Array.from({ length: 100 }, () => execution("webhooks", open())),
  );
  leave();
  for (const place of line) (await place)();
  // The bytes came back with the places.
  const again = await execution("webhooks", open());
  const large = execution("webhooks", open(), 30 * MIB);
  again();
  (await large)();
});

test("a lane of long polls refuses at once, also while the Hub writes", async () => {
  const { execution } = createLanes({ feed: 1, viewer: 1 }, () => true);
  for (const lane of ["feed", "viewer"] as const) {
    const leave = await execution(lane, open());
    await expect(execution(lane, open())).rejects.toThrow("lane is full");
    leave();
  }
});

const GONE = "The request is invalid";

/** One place in the lane, and a disk that hangs until it answers. */
function hangingDisk() {
  const disk = Promise.withResolvers<void>();
  const { execution } = createLanes({ webhooks: 1 }, () => true);
  const stored: string[] = [];
  const defects: unknown[] = [];
  return {
    stored,
    defects,
    answers: disk.resolve,
    /** A complete delivery. Its failure is what its sender would be told. */
    deliver(name: string, timeoutMs: number, mebibytes = 0) {
      const socket = new Socket();
      const reply = withinRequestDeadline(
        socket,
        0,
        timeoutMs,
        async ({ deadline, check, outlive }) => {
          outlive();
          const bytes = mebibytes * 1024 * 1024;
          const leave = await execution("webhooks", deadline.signal, bytes);
          try {
            check();
            await disk.promise;
            stored.push(name);
          } finally {
            leave();
          }
        },
        (cause) => defects.push(cause),
      );
      const failure = reply.then(
        () => undefined,
        (error: Error) => error.message,
      );
      return { failure, hangUp: () => socket.destroy() };
    },
  };
}

test("a complete delivery in line keeps its room and is done although its sender hung up", async () => {
  const hub = hangingDisk();
  const started = hub.deliver("started", 40_000);
  const left = hub.deliver("left", 40_000, 30);
  left.hangUp();
  expect(await left.failure).toBe(GONE);
  // Its room is still taken.
  expect(await hub.deliver("too much", 40_000, 3).failure).toBe(
    "The request lane is full",
  );
  const next = hub.deliver("next", 40_000);
  hub.answers();
  expect(await Promise.all([started.failure, next.failure])).toEqual([
    undefined,
    undefined,
  ]);
  expect(hub.stored).toEqual(["started", "left", "next"]);
  expect(hub.defects).toEqual([]);
});

test("a delivery whose sender hung up gives its room back at its deadline, unless it has started", async () => {
  const hub = hangingDisk();
  const started = hub.deliver("started", 50);
  const left = hub.deliver("left", 50, 30);
  started.hangUp();
  left.hangUp();
  expect(await Promise.all([started.failure, left.failure])).toEqual([
    GONE,
    GONE,
  ]);
  await Bun.sleep(100);
  // The disk still hangs, and a sender that waits finds room.
  const waits = hub.deliver("waits", 40_000, 30);
  hub.answers();
  expect(await waits.failure).toBeUndefined();
  expect(hub.stored).toEqual(["started", "waits"]);
  expect(hub.defects).toEqual([]);
});
