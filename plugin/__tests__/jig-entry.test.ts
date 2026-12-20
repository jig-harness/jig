import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { parseCommandLine } from "../jig.ts";

const entry = resolve(import.meta.dir, "../jig.ts");

/** `jig <args>`, run from a scratch directory that is also its home. */
function jig(...args: string[]) {
  const home = mkdtempSync(join(tmpdir(), "jig-entry-"));
  return Bun.spawnSync([process.execPath, "--no-env-file", entry, ...args], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      JIG_HOME: join(home, ".jig"),
      CODEX_HOME: join(home, ".codex"),
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30000,
  });
}

test("gc and budget are not commands of the plugin", () => {
  for (const name of ["gc", "budget", "status", "receipts", "run"]) {
    const result = jig(name, "--help");
    expectSpawnExit(result, 2);
    expect(result.stdout.toString()).toBe("");
    expect(result.stderr.toString()).toContain(name);
  }
});

test("dispatch is not a command", () => {
  const help = jig("dispatch", "--help");
  expectSpawnExit(help, 2);
  expect(help.stdout.toString()).toBe("");
  expect(help.stderr.toString()).toContain("dispatch");
  expect(jig("--help").stdout.toString()).not.toContain("dispatch");
});

const VERBS = ["install", "uninstall", "upgrade", "doctor"];

test.each([
  [["--help"], [...VERBS, "completion"]],
  [["help"], [...VERBS, "completion"]],
  [
    ["install", "--help"],
    ["--yes", "--no-upgrade"],
  ],
  [
    ["uninstall", "--help"],
    ["--machine", "--yes"],
  ],
  [
    ["upgrade", "--help"],
    ["--claude", "--codex", "--channel", "--source", "--jobs-only", "--json"],
  ],
  [["help", "doctor"], ["--json"]],
])("jig %p prints help naming its commands and exits 0", (args, names) => {
  const result = jig(...args);
  expectSpawnExit(result, 0);
  for (const name of names) expect(result.stdout.toString()).toContain(name);
  expect(result.stderr.toString()).toBe("");
});

test("help names no command the plugin lacks", () => {
  const help = jig("--help").stdout.toString();
  for (const name of ["status", "receipts", "COMPONENT", "--repo", "--env"])
    expect(help).not.toContain(name);
});

test.each(["bash", "zsh", "fish", "pwsh", "nu"])(
  "jig completion %s prints a completion script and exits 0",
  (shell) => {
    const result = jig("completion", shell);
    expectSpawnExit(result, 0);
    expect(result.stdout.toString()).toContain("jig");
  },
);

test.each([
  [[], "No matching command"],
  [["install", "bogus"], "`bogus`"],
  [["install", "gc"], "`gc`"],
  [["install", "--repo"], "`--repo`"],
  [["install", "--machine"], "`--machine`"],
  [["uninstall", "--env"], "`--env`"],
  [["upgrade", "--channel", "beta"], '"beta"'],
  [["upgrade", "--claude", "--codex"], "cannot be used together"],
  [["upgrade", "--source"], "`--source`"],
  [["upgrade", "--jobs-only", "--claude"], "takes no --claude"],
  [
    ["upgrade", "--channel", "latest", "--source", "/src/jig"],
    "has no channels",
  ],
  [["doctor", "bogus"], "`bogus`"],
  [["doctor", "--yes"], "`--yes`"],
])("jig %p is refused with exit 2 and the reason", (args, reason) => {
  const result = jig(...args);
  expectSpawnExit(result, 2);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toContain(reason);
});

test.each([
  [["install"], { verb: "install", noUpgrade: false, confirm: false }],
  [
    ["install", "--no-upgrade", "--yes"],
    { verb: "install", noUpgrade: true, confirm: true },
  ],
  [
    ["uninstall", "--machine", "--yes"],
    { verb: "uninstall", machine: true, confirm: true },
  ],
  [["doctor", "--json"], { verb: "doctor", json: true }],
])("the lifecycle verb jig %p parses", async (args, parsed) => {
  expect((await parseCommandLine(args)) as unknown).toStrictEqual(parsed);
});
