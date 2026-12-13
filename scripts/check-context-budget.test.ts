import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { expectSpawnExitNot } from "../lib/test-helpers/expect-spawn-exit.ts";

const script = join(import.meta.dir, "check-context-budget.ts");
const scratch = mkdtempSync(join(tmpdir(), "jig-context-budget-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let roots = 0;
/** A repository root outside git, with the plugin's skills and agents folders. */
function repo(pluginSkills: Record<string, string>): string {
  const root = join(scratch, `case-${roots++}`);
  mkdirSync(join(root, "plugin/agents"), { recursive: true });
  writeFileSync(join(root, "AGENTS.md"), "# Agent instructions\n");
  for (const [name, description] of Object.entries(pluginSkills))
    skill(join(root, "plugin/skills"), name, description);
  return root;
}

function skill(dir: string, name: string, content: string) {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(
    join(dir, name, "SKILL.md"),
    content.startsWith("---")
      ? content
      : `---\nname: ${name}\ndescription: ${JSON.stringify(content)}\n---\nBody.\n`,
  );
}

// Twelve skills of 220-character descriptions each: one folder of them fits
// Jig's 5,500-character listing cap, two do not.
function twelve(prefix: string): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [
      `${prefix}${String(i).padStart(2, "0")}`,
      "a".repeat(220),
    ]),
  );
}

function run(root: string) {
  const result = Bun.spawnSync([process.execPath, script, root], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    output: `${result.stdout}${result.stderr}`,
  };
}

test("no repository skills folder measures the plugin alone", () => {
  expectSpawnExit(run(repo(twelve("p"))), 0);
});

test("repository skills are charged by their bare name, not the plugin's", () => {
  // Filled to exactly the 5,500-character listing cap with the repository
  // skills' bare names; with "jig:" before each of the twelve it would not fit.
  const root = repo(twelve("p"));
  const own = { ...twelve("o") };
  own.o11 = "a".repeat(201);
  for (const [name, description] of Object.entries(own))
    skill(join(root, ".claude/skills"), name, description);
  const result = run(root);
  expectSpawnExit(result, 0);
  expect(result.output).toContain("skill listing 5500 / 5500");
});

// Creating a symbolic link on Windows needs Developer Mode or elevation,
// which contributors are not required to have.
test.skipIf(process.platform === "win32")(
  "a broken link where the repository skills would be fails the gate",
  () => {
    const root = repo({ p0: "A plugin skill." });
    mkdirSync(join(root, ".claude"));
    symlinkSync(join(root, "missing"), join(root, ".claude/skills"));
    expectSpawnExitNot(run(root), 0);
  },
);

test("a malformed repository skill fails the gate", () => {
  const root = repo({ p0: "A plugin skill." });
  skill(join(root, ".claude/skills"), "bad", "---\nname: bad\n---\n");
  expectSpawnExit(run(root), 1);
});

test("plugin and repository skills share one session listing", () => {
  const root = repo(twelve("p"));
  for (const [name, description] of Object.entries(twelve("o")))
    skill(join(root, ".claude/skills"), name, description);
  const result = run(root);
  expectSpawnExit(result, 1);
  expect(result.output).toContain("skill listing is");
});

test("a repository skill over the soft description target fails", () => {
  const root = repo({ p0: "A plugin skill." });
  skill(join(root, ".claude/skills"), "long", "a".repeat(251));
  expectSpawnExit(run(root), 1);
});

test("a 250-character description passes and 251 fails by the soft cap", () => {
  const ok = repo({ p0: "a".repeat(250) });
  expectSpawnExit(run(ok), 0);
  const bad = repo({ p0: "a".repeat(251) });
  const result = run(bad);
  expectSpawnExit(result, 1);
  expect(result.output).toContain("250");
});

test("an instruction chain over 18,000 bytes fails the gate", () => {
  const root = repo({ p0: "A plugin skill." });
  writeFileSync(join(root, "AGENTS.md"), "x".repeat(18_001));
  expectSpawnExit(run(root), 1);
});
