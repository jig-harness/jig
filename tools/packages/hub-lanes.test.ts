// A full lane refuses at once, unless the Hub is waiting for its own disk.
import { expect, test } from "bun:test";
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
