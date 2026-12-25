// Who takes the Hub's one writer next.
import { expect, test } from "bun:test";
import {
  inNoHurry,
  writeFirst,
  writerTurns,
} from "../../packages/hub/src/adapters/writer-turn.ts";

test("what has only seconds goes before what waits already, each in order of arrival", async () => {
  const take = writerTurns();
  const order: string[] = [];
  const write = async (name: string) => {
    const end = await take();
    order.push(name);
    await Bun.sleep(1);
    end();
  };
  await Promise.all([
    write("running"),
    write("delivery 1"),
    write("delivery 2"),
    writeFirst(() => write("renewal 1")),
    writeFirst(async () => {
      // What a decision sets off later is not urgent itself.
      const later = inNoHurry(() => write("follow-up"));
      await write("renewal 2");
      await later;
    }),
  ]);
  expect(order).toEqual([
    "running",
    "renewal 1",
    "renewal 2",
    "delivery 1",
    "delivery 2",
    "follow-up",
  ]);
  // Nobody holds the writer now.
  (await take())();
});
