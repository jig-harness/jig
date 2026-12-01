/**
 * Stopping the reader stops the sends running under it: `stopActChildren`
 * ends a child that has not finished, with its process group.
 */
import { describe, expect, it } from "bun:test";
import { spawnSend, stopActChildren } from "../lib/dashboard-act-send.ts";

describe("stopActChildren", () => {
  it("ends a send still running", async () => {
    const started = Date.now();
    const run = spawnSend(
      [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
      { PATH: process.env.PATH ?? "" },
      30_000,
    );
    await Bun.sleep(300);
    stopActChildren();
    const result = await run;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.ok && result.value.exit === 0).toBe(false);
  });
});
