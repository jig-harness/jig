// What an agent is told to hand over, and what is said of one that ended: its
// order's files by whether they are due, and its final-output diagnostic.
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
      if (kind === "pickup.execute") {
        expect(prompt).toContain(
          "Stage all intended changes, including new files",
        );
        expect(prompt).toContain("git diff --cached --binary <base> --");
      }
    },
  );
});

test("only an isolated conflict order says that its merge is started", () => {
  const started = "is started in your checkout";
  const promptOf = (kind: string, isIsolated: boolean) =>
    orderPrompt({ kind, payload: { execution: { procedure: "p" } } } as Order, {
      ...{ snapshot: "/s.json", outputDir: "/out" },
      pluginRoot: "/p",
      isIsolated,
    });
  expect(promptOf("conflict.resolve", true)).toContain(started);
  expect(promptOf("conflict.resolve", false)).not.toContain(started);
  expect(promptOf("ci.repair", true)).not.toContain(started);
});

describe("an agent's last words", () => {
  const SIGN_IN = "sign-in-of-the-agent";
  const said = (stdout: string, outputDir = "/none"): string =>
    lastWords("claude-code", { code: 0, signal: null, stdout }, outputDir);

  test("report how it ended, what it cost and whether it left output", () => {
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
        "claude-code ended with exit code 0 (success, 4 turns, 10 s, $0.05, 1 denied); 1 output entries; agent returned final text",
      );
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test("are bounded, on one line, and never hold its sign-in", () => {
    const told = said(`\u001b[2J${"b".repeat(5_000)}\n${SIGN_IN}`);
    expect(told).not.toContain(SIGN_IN);
    expect(told).not.toContain("\n");
    expect(told.length).toBeLessThan(200);
    expect(said("")).toEndWith("no final text");
  });

  test("summarizes the result without copying free text or filenames", () => {
    const out = mkdtempSync(join(tmpdir(), "jig-words-"));
    try {
      const alternate = Buffer.from(SIGN_IN).toString("base64");
      writeFileSync(join(out, alternate), "");
      const told = said(
        JSON.stringify({
          type: "result",
          subtype: `${"x".repeat(195)}${SIGN_IN}`,
          result: `${alternate} Please run /login`,
        }),
        out,
      );
      expect(told).not.toContain(alternate);
      expect(told).not.toContain(`x${SIGN_IN.slice(0, 5)}`);
      expect(told).toContain("sign-in required");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
