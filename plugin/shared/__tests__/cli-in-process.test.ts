import { describe, expect, it } from "bun:test";
import { cliScopeSignal, runCliInProcess, withRunScope } from "../cli.ts";

describe("runCliInProcess deadlines", () => {
  it("returns at the deadline even when the entry never reaches a scoped runner", async () => {
    let finished = false;
    const started = performance.now();
    const res = await runCliInProcess(
      async () => {
        await Bun.sleep(300);
        finished = true;
        return 0;
      },
      { timeoutSec: 0.02 },
    );
    // The wait itself ends at the bound: a non-cooperative entry cannot hold
    // the caller past it, whatever the entry does with the signal.
    expect(res.code).toBe(124);
    expect(res.timedOut).toBe(true);
    expect(finished).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("waits for a cooperative entry to stop before returning the deadline", async () => {
    let stopped = false;
    const res = await runCliInProcess(
      async () => {
        try {
          await new Promise<void>((_resolve, reject) => {
            const signal = cliScopeSignal();
            if (signal === undefined) return;
            const abort = () => reject(signal.reason);
            if (signal.aborted) abort();
            else signal.addEventListener("abort", abort, { once: true });
          });
        } finally {
          stopped = true;
        }
        return 0;
      },
      { timeoutSec: 0.02 },
    );
    // The caller sees the timeout only after the entry has stopped, so it
    // cannot still be holding a resource (or acquiring one) behind its back.
    expect(res.timedOut).toBe(true);
    expect(stopped).toBe(true);
  });

  it("combines a caller signal with the enclosing scope's deadline signal", async () => {
    const caller = new AbortController();
    let seen: AbortSignal | undefined;
    const runner = withRunScope<
      { code: number },
      { signal?: AbortSignal; timeoutSec?: number }
    >(async (_argv, opts) => {
      seen = opts.signal;
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) resolve();
        else
          opts.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
      });
      return { code: 124 };
    });

    // A caller signal that never aborts must not replace the scope's
    // deadline: the scope deadline still cancels work that carries both.
    const res = await runCliInProcess(
      async () => {
        await runner(["git"], { signal: caller.signal });
        return 0;
      },
      { timeoutSec: 0.02 },
    );
    expect(res.timedOut).toBe(true);
    expect(seen?.aborted).toBe(true);
    expect(caller.signal.aborted).toBe(false);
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
