// What a stop of the installed Hub waits for on its disk, and what a kill or a
// power cut in the middle of it leaves for the next start, with the recovery log
// in a file.
import { expect, test } from "bun:test";
import { withProgram } from "./hub-program-install.ts";
import { opened, stopCases } from "./hub-stop-flushes-cases.ts";

stopCases({
  log: "a file",
  anchored: false,
  withLog: (check) =>
    withProgram(async (program) => check(await opened(program))),
});

test("a run counts as ended after a stop with slow flushes, and after one that met its limit in them", async () => {
  await withProgram(async (program) => {
    const hub = await opened(program);
    expect((await hub.cycle({ FLUSH_MS: "400" })).killed).toBe(false);
    expect(hub.ended()).toBeNumber();
    const late = await hub.cycle({ FLUSH_MS: "9000", limitMs: 1_500 });
    expect(late.killed).toBe(true);
    expect(hub.ended()).toBeNumber();
    expect((await hub.cycle()).killed).toBe(false);
  });
}, 60_000);

test("a stop that arrives in the middle of a fold answers, ends the run and loses nothing", async () => {
  await withProgram(async (program) => {
    const hub = await opened(program);
    expect((await hub.cycle()).killed).toBe(false);
    const stopped = await hub.cycle({ FLUSH_FOLD: "500" });
    expect(stopped.killed).toBe(false);
    expect(stopped.flushes.slice(0, 2)).toEqual([
      "SIGTERM",
      "after wal_checkpoint hub.sqlite",
    ]);
    expect(hub.ended()).toBeNumber();
    expect((await hub.cycle()).killed).toBe(false);
  });
}, 60_000);
