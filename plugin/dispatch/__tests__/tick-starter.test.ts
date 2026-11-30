/**
 * A tick's receipt says what started it: the sweep (the timer, whose
 * launcher passes its scheduled upgrade), a wake by its requesters, the
 * `jig` command run directly, or another launcher that names itself; a
 * receipt an earlier release wrote with `timer` reads as `sweep`.
 */
import { afterEach, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { TickReceipt } from "../receipts.ts";
import { broughtBy, isSweep, tickCauses } from "../lib/tick-starter.ts";
import { type World, world } from "./fixtures.ts";

const DISPATCH = resolve(import.meta.dir, "..");
let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

function entry(w: World): string {
  const path = join(w.root, "starter-tick.ts");
  writeFileSync(
    path,
    `const { runTick } = await import(${JSON.stringify(`${DISPATCH}/tick.ts`)});
const result = await runTick({ repos: [process.cwd()] });
if ("held" in result) throw new Error("fixture tick lock held");
console.log(JSON.stringify({ receipt: result.receipt, starter: process.env.JIG_STARTED_BY ?? null }));
`,
  );
  return path;
}

it("records the sweep, a wake's requesters, the jig command and another launcher as what started the tick", async () => {
  const w = world();
  current = w;
  const script = entry(w);
  const started = async (env: Record<string, string>) => {
    const r = await w.dispatch([], script, env);
    expect(r.stdout, r.stderr).not.toBe("");
    return JSON.parse(r.stdout) as {
      receipt: TickReceipt;
      starter: string | null;
    };
  };
  const timer = await started({
    JIG_SCHEDULED_UPGRADE: JSON.stringify({
      outcome: "withheld",
      detail: "the interval's attempt was already made",
      at: "2026-11-20T12:00:00.000Z",
    }),
  });
  expect(timer.receipt.startedBy).toBe("sweep");
  // A launcher an earlier release wrote names the timer's tick `timer`.
  const legacy = await started({ JIG_STARTED_BY: "timer" });
  expect(legacy.receipt.startedBy).toBe("sweep");
  const woken = await started({ JIG_STARTED_BY: "wake" });
  expect(woken.receipt.startedBy).toBe("wake");
  // Two requesters inside the wake's minute are both kept, each once.
  const both = await started({
    JIG_STARTED_BY: "wake:send, probe:forge,wake:send",
  });
  expect(both.receipt.startedBy).toBe("wake:send,probe:forge");
  // A name past the limit is shortened, never dropped.
  const long = await started({ JIG_STARTED_BY: "x".repeat(400) });
  expect(long.receipt.startedBy).toBe("x".repeat(300));
  const command = await started({ JIG_STARTED_BY: "command" });
  expect(command.receipt.startedBy).toBe("command");
  const plugin = await started({ JIG_STARTED_BY: "orca-plugin" });
  expect(plugin.receipt.startedBy).toBe("orca-plugin");
  // The sessions the tick launches do not inherit what started it.
  expect(plugin.starter).toBeNull();
  const unsaid = await started({});
  expect(unsaid.receipt.startedBy).toBeUndefined();
}, 120_000);

it("reads a receipt's startedBy as its causes, an earlier release's timer as the sweep", () => {
  expect(tickCauses("timer")).toEqual(["sweep"]);
  expect(isSweep("timer")).toBe(true);
  expect(isSweep("sweep")).toBe(true);
  expect(isSweep(undefined)).toBe(false);
  expect(isSweep("sweep,wake:send")).toBe(false);
  expect(tickCauses("wake:send,probe:forge")).toEqual([
    "wake:send",
    "probe:forge",
  ]);
  // A wake, a probe and the local loop bring a change before the sweep; the sweep and a person's command do not.
  for (const cause of ["wake", "wake:send", "probe:forge", "local"])
    expect(broughtBy(cause)).toBe(true);
  for (const cause of ["sweep", "timer", "command", "orca-plugin", undefined])
    expect(broughtBy(cause)).toBe(false);
});
