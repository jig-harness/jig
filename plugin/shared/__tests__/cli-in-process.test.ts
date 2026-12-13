import { describe, expect, it } from "bun:test";
import { runCliInProcess, withRunScope } from "../cli.ts";

describe("runCliInProcess deadlines", () => {
  it("reports a late exit 0 as timed out rather than success", async () => {
    const res = await runCliInProcess(
      async () => {
        await Bun.sleep(80);
        return 0;
      },
      { timeoutSec: 0.02 },
    );
    expect(res.code).toBe(124);
    expect(res.timedOut).toBe(true);
  });

  it("aborts the scope's signal so work under way is cancelled at the deadline", async () => {
    let seen: AbortSignal | undefined;
    let aborted = false;
    const runner = withRunScope<
      { code: number },
      { signal?: AbortSignal; timeoutSec?: number }
    >(async (_argv, opts) => {
      seen = opts.signal;
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) {
          aborted = true;
          resolve();
          return;
        }
        opts.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve();
          },
          { once: true },
        );
      });
      return { code: 124 };
    });

    const res = await runCliInProcess(
      async () => {
        await runner(["git"], {});
        return 0;
      },
      { timeoutSec: 0.02 },
    );
    expect(aborted).toBe(true);
    expect(seen?.aborted).toBe(true);
    expect(res.timedOut).toBe(true);
  });
});
