/**
 * do-item's read-only scouts run on the host's `scout` worker role where it
 * is admitted. The procedure and the helper it runs are held together here:
 * each command it names resolves to a script the plugin ships, it runs the
 * scouts read-only on the `scout` role, its outcome table covers exactly
 * the outcomes `settle` returns, and every step that launches a scout sends
 * it through the procedure first.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { admission, settle } from "../../../shared/worker-delegation.ts";

const SKILL_DIR = resolve(import.meta.dir, "..");
const read = (relative: string): string =>
  readFileSync(resolve(SKILL_DIR, relative), "utf8");
const PROCEDURE = read("references/scout-workers.md");

/** Each fenced bash command in the procedure, one line each. */
function commands(): string[] {
  return [...PROCEDURE.matchAll(/```bash\n([^`]+?)\n```/g)].map(
    (match) => match[1] ?? "",
  );
}

describe("the scout worker procedure", () => {
  test("names only scripts the plugin ships", () => {
    const scripts = commands().flatMap((command) =>
      [...command.matchAll(/"<skill-dir>\/([^"]+\.(?:ts|toml))"/g)].map(
        (match) => match[1] ?? "",
      ),
    );
    expect(scripts).toContain("../../shared/worker-delegation.ts");
    expect(scripts).toContain("../../jig.ts");
    for (const script of scripts)
      expect(existsSync(resolve(SKILL_DIR, script))).toBe(true);
  });

  test("checks and runs the scout role read-only", () => {
    const [admit, run, settled] = commands();
    expect(admit).toContain('worker-delegation.ts" admit --role scout');
    expect(run).toContain("worker run --role scout --mode ro");
    expect(settled).toContain('worker-delegation.ts" settle --role scout');
  });

  test("its outcome table covers every outcome settle returns", () => {
    const table = [...PROCEDURE.matchAll(/^\| `([a-z]+)` \|/gm)]
      .map((match) => match[1])
      .filter((cell) => cell !== "outcome");
    const ok = JSON.stringify({
      tree_clean: true,
      briefs: [{ brief_path: "a.md", status: "ok", outbox_md: "/o/a.md" }],
    });
    const returned = new Set([
      settle(0, ok, ["a.md"]).outcome,
      settle(0, ok, ["a.md", "b.md"]).outcome,
      settle(3, null, ["a.md"]).outcome,
      settle(1, JSON.stringify({ tree_clean: false, briefs: [] })).outcome,
    ]);
    expect(new Set(table)).toEqual(returned);
  });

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

  test("a scout role the host admits takes the scouts whatever model they resolved", () => {
    const check = {
      exit: 0,
      stderr: "",
      stdout: JSON.stringify({
        available: true,
        account: "flat-account",
        model: "another-provider-model",
        timeout_ms: 240_000,
        available_slots: 2,
      }),
    };
    expect(admission("scout", check, "haiku", 2).use).toBe(true);
  });
});

describe("every step that launches a read-only scout reads the procedure first", () => {
  test.each([
    ["SKILL.md", "Before launching any read-only scout"],
    ["references/pickup-intake.md", "3. Run each scout named in the result"],
    ["references/pickup-intake.md", "5. **The footprint scout**"],
    ["references/claim-and-delegation.md", "**Bug pattern pre-scout"],
    [
      "references/claim-and-delegation.md",
      "Step 2 returned `reuse`, run the scouts",
    ],
  ])("%s: %s", (file, step) => {
    const text = read(file);
    const start = text.indexOf(step);
    expect(start).toBeGreaterThanOrEqual(0);
    const paragraph = text.slice(start, text.indexOf("\n\n", start));
    expect(paragraph).toContain("scout-workers.md");
  });
});
