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

test("a line has an end", async () => {
  const { execution } = createLanes({ ack: 1 }, () => true);
  const leave = await execution("ack", open());
  const line = Array.from({ length: 256 }, () => execution("ack", open()));
  await expect(execution("ack", open())).rejects.toThrow("lane is full");
  leave();
  for (const place of line) (await place)();
});
