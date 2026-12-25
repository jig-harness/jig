// Who takes the Hub's one writer next.
import { expect, test } from "bun:test";
import {
  inNoHurry,
  writeFirst,
  writerTurns,
} from "../../packages/hub/src/adapters/writer-turn.ts";

/** Runs what `asked` asks for while the writer is held, and gives its order. */
async function orderOf(
  asked: (write: (name: string, harmless?: boolean) => Promise<void>) => void,
) {
  const { take } = writerTurns();
  const order: string[] = [];
  const turns: Promise<void>[] = [];
  const write = (name: string, harmless?: boolean) => {
    const turn = (async () => {
      const end = await take(harmless);
      order.push(name);
      await Bun.sleep(1);
      end();
    })();
    turns.push(turn);
    return turn;
  };
  void write("running");
  asked(write);
  for (const turn of turns) await turn;
  // Nobody holds the writer now.
  (await take())();
  return order.slice(1);
}

test("a hurried harmless turn passes harmless ones, each in order of arrival", async () => {
  expect(
    await orderOf((write) => {
      void write("delivery 1", true);
      void write("delivery 2", true);
      void writeFirst(() => write("renewal 1", true));
      void writeFirst(() => {
        // What a decision sets off later is not urgent itself.
        void inNoHurry(() => write("follow-up", true));
        return write("renewal 2", true);
      });
    }),
  ).toEqual([
    "renewal 1",
    "renewal 2",
    "delivery 1",
    "delivery 2",
    "follow-up",
  ]);
});

test("a turn that nobody called harmless is a barrier: it passes nothing and nothing passes it", async () => {
  expect(
    await orderOf((write) => {
      void write("delivery 1", true);
      void writeFirst(() => write("new kind"));
      void write("delivery 2", true);
      void writeFirst(() => write("renewal", true));
    }),
  ).toEqual(["delivery 1", "new kind", "renewal", "delivery 2"]);
});

test("every barrier is counted when it is asked for", async () => {
  const { take, barriers } = writerTurns();
  const end = await take(true);
  expect(barriers()).toBe(0);
  const waiting = take();
  expect(barriers()).toBe(1);
  end();
  (await waiting)();
});
