/**
 * The review's read-only passes go to an admitted `jig worker` role through
 * `shared/worker-delegation.ts`. The procedure and the helper are held
 * together here: its commands resolve to scripts the plugin ships and pass
 * the resolved model to the admission, its outcome table covers exactly the
 * outcomes `settle` returns, and a routine review's worker takes the passes
 * whatever model the review resolved while a high-risk one does not.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { admission, settle } from "../../../shared/worker-delegation.ts";

const SKILL_DIR = resolve(import.meta.dir, "..");
const PROCEDURE = readFileSync(
  resolve(SKILL_DIR, "references/worker.md"),
  "utf8",
);

function commands(): string[] {
  return [...PROCEDURE.matchAll(/```sh\n([^`]+?)\n```/g)].map(
    (match) => match[1] ?? "",
  );
}

function admittedAs(model: string): Parameters<typeof admission>[1] {
  return {
    exit: 0,
    stderr: "",
    stdout: JSON.stringify({
      available: true,
      account: "flat-account",
      model,
      timeout_ms: 240_000,
      available_slots: 4,
    }),
  };
}

describe("the review worker procedure", () => {
  test("names only scripts the plugin ships and passes the resolved model", () => {
    const [admit, run, settled] = commands();
    expect(admit).toContain('worker-delegation.ts" admit --role "<role>"');
    expect(admit).toContain('--model "<resolved model>"');
    expect(run).toContain("worker run --role");
    expect(run).toContain("--mode ro");
    expect(settled).toContain('worker-delegation.ts" settle');
    expect(settled).toContain('--role "<role>"');
    expect(settled).toContain('--model "<resolved model>"');
    for (const command of commands())
      for (const match of command.matchAll(/"<skill-dir>\/([^"]+)"/g))
        expect(existsSync(resolve(SKILL_DIR, match[1] ?? ""))).toBe(true);
  });

  test("its outcome table covers every outcome settle returns", () => {
    const table = [...PROCEDURE.matchAll(/^\| `([a-z]+)` \|/gm)]
      .map((match) => match[1])
      .filter((cell) => cell !== "outcome");
    const ok = JSON.stringify({
      tree_clean: true,
      briefs: [{ brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" }],
    });
    expect(new Set(table)).toEqual(
      new Set([
        settle(0, ok, ["a.md"]).outcome,
        settle(0, ok, ["a.md", "b.md"]).outcome,
        settle(2, null).outcome,
        settle(1, JSON.stringify({ tree_clean: false, briefs: [] })).outcome,
      ]),
    );
  });
});

describe("refusals stop the worker attempt", () => {
  test("forbids looping on a capacity-exhausted refusal and requires immediate native fallback", () => {
    const start = PROCEDURE.indexOf("- **`use: false`**:");
    const admission =
      start < 0 ? "" : (PROCEDURE.slice(start).split(/\n\n|\n## /)[0] ?? "");
    const row = (name: string): string =>
      PROCEDURE.split("\n").find((line) =>
        line.startsWith(`| \`${name}\` |`),
      ) ?? "";
    const partial = row("partial");
    const native = row("native");

    expect(admission).toContain("capacity-exhausted");
    expect(admission.toLowerCase()).toContain("never retry");
    expect(admission).toContain("`retry` is always `false`");
    expect(admission).toContain("native way");

    expect(partial).toContain("never retry");
    expect(partial).toContain("refused brief is not retried");
    expect(partial).toContain("native way");

    expect(native).toContain("capacity-exhausted");
    expect(native.toLowerCase()).toContain("never retry");
    expect(native).toContain("`retry` is always `false`");
    expect(native).toContain("native way");
  });
});

describe("routine routing and the worker's model", () => {
  test("a routine review routed to a tier runs on the admitted review role", () => {
    expect(admission("review", admittedAs("gpt-6"), "standard").use).toBe(true);
  });

  test("a routine review routed to a native model runs on the admitted review role", () => {
    expect(admission("review", admittedAs("gpt-6"), "sonnet").use).toBe(true);
  });

  test("a high-risk review keeps its resolved model", () => {
    expect(
      admission("review-high-risk", admittedAs("gpt-6"), "opus").code,
    ).toBe("model-mismatch");
  });
});
