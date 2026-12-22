import { expect, test } from "bun:test";
import { run } from "../proc.ts";

test.skipIf(process.platform === "win32")(
  "an abort ends a child that ignores SIGTERM, without waiting for its deadline",
  async () => {
    const controller = new AbortController();
    const started = Date.now();
    const pending = run(
      ["sh", "-c", "trap '' TERM; while :; do sleep 1; done"],
      {
        timeoutSec: 60,
        signal: controller.signal,
        reapGroup: true,
      },
    );
    setTimeout(() => controller.abort(), 200);
    const done = await pending;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(done.timedOut).toBe(false);
    expect(done.code).not.toBe(0);
  },
);
