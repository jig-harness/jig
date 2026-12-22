// Scope: what the usage file of an attempt says between two runs of its agent.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attemptUsage } from "../../../packages/harness/src/attempt-usage.ts";
import type { Order } from "../../../packages/harness/src/protocol.ts";

test("a finished run is no longer the whole once a correction started", () => {
  const dir = mkdtempSync(join(tmpdir(), "attempt-usage-"));
  try {
    const file = join(dir, "usage.json");
    const order = {
      kind: "pickup.execute",
      payload: {
        workId: "w",
        attempt: 1,
        execution: { model: "claude-sonnet-5-5" },
      },
    } as unknown as Order;
    const usage = attemptUsage(order, "claude-code", file, () => undefined);
    const said = () =>
      JSON.parse(readFileSync(file, "utf8")) as {
        coverage: string;
        usage: { inputTokens: number };
      };
    const result = {
      type: "result",
      num_turns: 1,
      modelUsage: { m: { inputTokens: 4, outputTokens: 2 } },
    };
    const first = usage.start();
    first.write(Buffer.from(`${JSON.stringify(result)}\n`));
    first.end(true);
    expect(said()).toMatchObject({
      coverage: "complete",
      usage: { inputTokens: 4 },
    });
    // An attempt that is killed now had asked a model again.
    usage.start();
    expect(said()).toMatchObject({
      coverage: "partial",
      usage: { inputTokens: 4 },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
