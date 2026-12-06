/**
 * dispatch: a child a bounded read spawns is stopped at the tick's bound
 * (`lib/sources/bounded.ts` `heldChild`), beside the deadline its own
 * options carry. `within` alone would only stop the waiting: the child
 * would keep running — and a `gh` child keep spending the forge's quota —
 * after the tick has given up on the read and moved on to its fallback.
 * Without a bound the child starts and runs plainly.
 */
import { describe, expect, it } from "bun:test";
import { run } from "../../skills/drive-pr/scripts/lib/proc.ts";
import { boundAt, heldChild, type TickBound } from "../lib/sources/bounded.ts";

/** A child that, left alone, outlives every bound this file makes. */
const OUTLIVES = `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);`;

describe("a child held to the tick's bound", () => {
  it("is stopped once the bound ends, long before its own work would finish", async () => {
    const bound = boundAt(Date.now() + 100) as TickBound;
    const began = Date.now();
    const reply = await heldChild(
      (onSpawn) =>
        run([process.execPath, "--no-env-file", "-e", OUTLIVES], {
          stderr: "pipe",
          onSpawn,
        }),
      bound,
    );
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(reply.code).not.toBe(0);
    expect(reply.spawnFailed).toBe(false);
  }, 20_000);

  it("is stopped at once by a bound that already ended", async () => {
    const bound = {
      deadline: Date.now() - 1,
      signal: AbortSignal.abort(new Error("the tick's deadline passed")),
    } as TickBound;
    const began = Date.now();
    const reply = await heldChild(
      (onSpawn) =>
        run([process.execPath, "--no-env-file", "-e", OUTLIVES], {
          stderr: "pipe",
          onSpawn,
        }),
      bound,
    );
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(reply.code).not.toBe(0);
  }, 20_000);

  it("runs to completion without a bound", async () => {
    const reply = await heldChild(
      (onSpawn) =>
        run(
          [
            process.execPath,
            "--no-env-file",
            "-e",
            `process.stdout.write("done")`,
          ],
          {
            stderr: "pipe",
            onSpawn,
          },
        ),
      undefined,
    );
    expect(reply.code).toBe(0);
    expect(reply.stdout).toBe("done");
  });
});
