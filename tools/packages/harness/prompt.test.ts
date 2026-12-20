// What an agent is told to hand over, and what is said of one that ended: its
// order's files by whether they are due, and its last words without its
// sign-in.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastWords } from "../../../packages/harness/src/last-words.ts";
import { ORDER_KINDS } from "../../../packages/harness/src/orders.ts";
import { orderPrompt } from "../../../packages/harness/src/prompt.ts";
import type { Order } from "../../../packages/harness/src/protocol.ts";

const DUE = "You must hand over exactly one file of each of these kinds.";
const OPTIONAL = "You may add files of these kinds:";

describe("the instructions of an order", () => {
  test.each(Object.entries(ORDER_KINDS))(
    "of %s say which files are due",
    (kind, { artifacts }) => {
      const prompt = orderPrompt(
        { kind, payload: { execution: { procedure: "p" } } } as Order,
        { snapshot: "/s.json", outputDir: "/out", pluginRoot: "/plugin" },
      );
      const kindsAfter = (heading: string): string[] =>
        (prompt.split(heading)[1] ?? "")
          .split("\n\n")[0]
          ?.split("\n")
          .flatMap((line) => /^- ([a-z-]+):/.exec(line)?.[1] ?? []) ?? [];
      const ruled = (isDue: boolean): string[] =>
        Object.entries(artifacts).flatMap(([name, rule]) =>
          (rule === "one") === isDue ? [name] : [],
        );
      expect(kindsAfter(DUE)).toEqual(ruled(true));
      expect(kindsAfter(OPTIONAL)).toEqual(ruled(false));
    },
  );
});

describe("an agent's last words", () => {
  const SIGN_IN = "sign-in-of-the-agent";
  const said = (stdout: string, outputDir = "/none"): string =>
    lastWords("claude-code", { code: 0, signal: null, stdout }, outputDir, [
      SIGN_IN,
    ]);

  test("say how it ended, what it cost, what it left and what it said", () => {
    const out = mkdtempSync(join(tmpdir(), "jig-words-"));
    try {
      writeFileSync(join(out, "a.patch"), "x");
      const result = {
        type: "result",
        subtype: "success",
        num_turns: 4,
        duration_ms: 9_600,
        total_cost_usd: 0.0512,
        permission_denials: [{}],
        result: "Done.\nI wrote the patch.",
      };
      expect(said(`noise\n${JSON.stringify(result)}\n`, out)).toBe(
        'claude-code ended with exit code 0 (success, 4 turns, 10 s, $0.05, 1 denied); it left a.patch; its last words: "Done. I wrote the patch."',
      );
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("are bounded, on one line, and never hold its sign-in", () => {
    // The cut falls inside the sign-in, which is taken out before it.
    const tail = "e".repeat(1_000 - 5);
    const told = said(`\u001b[2J${"b".repeat(5_000)}${SIGN_IN}${tail}`);
    expect(told).toContain("it left nothing");
    expect(told).not.toContain(SIGN_IN.slice(-5));
    expect(told).toContain(tail);
    expect(told.length).toBeLessThan(1_200);
    expect(said(`\u001b[2Ja\nb`)).toEndWith('its last words: "[2Ja b"');
    expect(said("")).toEndWith("it said nothing");
  });
});
