// Scope: which answers count as having lost the prompt cache, and what the
// harness and the dispatcher make of the count.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Grant } from "../../../packages/dispatcher/src/host/hub.ts";
import { measuredIn } from "../../../packages/dispatcher/src/host/usage.ts";
import { attemptUsage } from "../../../packages/harness/src/attempt-usage.ts";
import { cacheMisses } from "../../../packages/harness/src/cache-misses.ts";
import type { Order } from "../../../packages/harness/src/protocol.ts";
import { meterFor } from "../../../packages/harness/src/usage-meters.ts";

/** An answer whose prompt held `read` tokens from the cache and `fresh` others. */
const answer = (
  read: number | undefined,
  fresh: number,
  { conversation = "main", model = "m" } = {},
) => ({
  conversation,
  used: { model, input: 0, output: 1, cacheRead: read, cacheWrite: fresh },
});

describe("an answer lost the cache", () => {
  test("when it read less than half of what the conversation had sent", () => {
    const start = answer(0, 20_000);
    expect(cacheMisses([start, answer(20_000, 500)])).toBe(0);
    expect(cacheMisses([start, answer(0, 20_500)])).toBe(1);
    // Only the system prompt was still there, which other runs keep warm.
    expect(cacheMisses([start, answer(9_000, 11_500)])).toBe(1);
    // A change near the end leaves most of the prompt where it was.
    expect(cacheMisses([start, answer(15_000, 5_500)])).toBe(0);
    expect(
      cacheMisses([
        start,
        answer(0, 20_500),
        answer(20_500, 9),
        answer(0, 3e4),
      ]),
    ).toBe(2);
  });

  test("but not at the start of a conversation, nor after its prompt was cut", () => {
    expect(cacheMisses([])).toBe(0);
    expect(cacheMisses([answer(0, 90_000)])).toBe(0);
    expect(cacheMisses([answer(0, 90_000), answer(0, 12_000)])).toBe(0);
    // A provider caches no prompt this short.
    expect(cacheMisses([answer(0, 3_000), answer(0, 3_100)])).toBe(0);
  });

  test("by its own conversation and model alone", () => {
    const main = answer(0, 20_000);
    const helper = { conversation: "helper" };
    const other = { model: "other" };
    expect(cacheMisses([main, answer(0, 30_000, helper)])).toBe(0);
    expect(cacheMisses([main, answer(0, 30_000, other)])).toBe(0);
    expect(
      cacheMisses([main, answer(0, 30_000, helper), answer(0, 20_100)]),
    ).toBe(1);
  });

  test("and one that states no cache reads leaves the count unknown", () => {
    expect(cacheMisses([answer(0, 9_000), answer(undefined, 9_100)])).toBe(
      undefined,
    );
    expect(cacheMisses([answer(0, 9_000), {}])).toBe(undefined);
  });
});

test("a sub-agent of Claude Code is a conversation of its own", () => {
  const said = (id: string, thread: string | null, read: number) =>
    `${JSON.stringify({
      type: "assistant",
      parent_tool_use_id: thread,
      message: {
        id,
        model: "m",
        usage: {
          input_tokens: 0,
          output_tokens: 1,
          cache_read_input_tokens: read,
          cache_creation_input_tokens: 30_000 - read,
        },
      },
    })}\n`;
  const read = (...lines: string[]) => {
    const meter = meterFor("claude-code", "m", []);
    meter.write(Buffer.from(lines.join("")));
    return meter.read()?.cacheMisses;
  };
  expect(read(said("a", null, 0), said("b", "task", 0))).toBe(0);
  expect(
    read(said("a", null, 0), said("b", "task", 0), said("c", "task", 0)),
  ).toBe(1);
  // The start and the end of one answer are one answer.
  expect(read(said("a", null, 0), said("a", null, 0))).toBe(0);
});

test("the count goes beside the usage, and the dispatcher reports it with the others", () => {
  const dir = mkdtempSync(join(tmpdir(), "cache-misses-"));
  try {
    const file = join(dir, "usage.json");
    const order = {
      kind: "pickup.execute",
      payload: { workId: "w", attempt: 1, execution: { model: "m" } },
    } as unknown as Order;
    const usage = attemptUsage(order, "codex", file, () => undefined);
    usage.start();
    for (const [index, read] of [0, 0, 29_000].entries())
      usage.passed(answer(read, 30_000 + index - read));
    const written = JSON.parse(readFileSync(file, "utf8")) as {
      cacheMisses: unknown;
      usage: Record<string, unknown>;
    };
    // A dispatcher from before the count refuses usage that it does not know.
    expect(written.cacheMisses).toBe(1);
    expect(written.usage).not.toHaveProperty("cacheMisses");
    const grant = {
      workId: "w",
      attempt: 1,
      leaseId: "1e1e1e1e1e1e1e1e1e1e1e1e1e1e0001",
      evidenceRevision: 1,
    } as Grant;
    expect(measuredIn(dir, grant)?.usage).toMatchObject({
      cacheMisses: 1,
      modelCalls: 3,
    });
    const { cacheMisses: _, ...older } = written;
    writeFileSync(file, JSON.stringify(older), { mode: 0o600 });
    const known = measuredIn(dir, grant)?.usage;
    expect(known).toMatchObject({ modelCalls: 3 });
    expect(known).not.toHaveProperty("cacheMisses");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
