import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { isInventory, type Workflow } from "../hub-parity/inventory.ts";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const CAPTURE = join(import.meta.dir, "..", "capture-hub-release.ts");
const temps: string[] = [];

export function cleanupReleaseTemps(): void {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
}

export function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

export function readJson<T>(
  path: string,
  matches: (value: unknown) => value is T,
): T {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!matches(value))
    throw new Defect(`Unexpected fixture contents in ${path}`);
  return value;
}

export function editJson<T>(
  path: string,
  matches: (value: unknown) => value is T,
  edit: (value: T) => void,
): void {
  const value = readJson(path, matches);
  edit(value);
  writeFileSync(path, JSON.stringify(value, null, 2));
}

export const editInventory = (dir: string, edit: (list: Workflow[]) => void) =>
  editJson(join(dir, "workflows.json"), isInventory, (r) => edit(r.workflows));

const PLUGIN_FILES: Record<string, string> = {
  ".claude-plugin/marketplace.json": '{"name":"fixture"}',
  ".agents/plugins/marketplace.json": '{"name":"fixture"}',
  "plugin/gc/bunfig.toml": "# no preloads\n",
  "plugin/skills/one/SKILL.md":
    '---\nname: one\ndescription: Does one thing.\nargument-hint: "<item> [--dry-run]"\n---\n\n# One\n',
  "plugin/skills/one/__tests__/ignored.test.ts": "// test only\n",
  "plugin/agents/judge.md":
    "---\nname: judge\ndescription: Rules on a finding.\ntools: Read\n---\n",
  "plugin/AGENTS.md": "Development instructions.\n",
  "plugin/CLAUDE.md": "Development instructions.\n",
  "plugin/__tests__/ignored.test.ts": "// test only\n",
  "plugin/hooks/hooks.json": JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          hooks: [
            {
              type: "command",
              command: "bun hooks/guard.ts",
              timeout: 5,
            },
          ],
        },
      ],
    },
  }),
  "plugin/hooks/codex-hooks.json": JSON.stringify({ hooks: {} }),
  "plugin/jig.ts": `const commands = JSON.parse(await Bun.file(import.meta.dir + "/commands.json").text());
const [name, ...rest] = process.argv.slice(2);
if (name === "--help") {
  console.log("Usage: jig COMMAND\\n");
  for (const command of commands) console.log("  " + command.padEnd(12) + "A command.");
  process.exit(0);
}
if (!commands.includes(name)) process.exit(2);
if (rest[0] === "--help") {
  console.log("Runs " + name + " at " + Date.now() + " in " + process.cwd() + " from " + import.meta.dir + "\\n");
  console.log("Called " + Date() + "\\n");
  console.log("  --flag VALUE  A flag.");
  console.log("  NAME          ");
  process.exit(0);
}
console.error("Error: Unexpected option or subcommand: \`" + rest[0] + "\`.");
process.exit(2);
`,
};

export const mapped = (id: string, entryPoint: string, args: string[]) => ({
  id,
  entryPoint,
  inputs: "fixture",
  arguments: args,
  result: "fixture",
  failures: ["fixture"],
  duties: [],
  evidence: "fixture",
});

export function git(repo: string, args: string[]): void {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      ...args,
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(result, 0, `git ${args.join(" ")}`);
}

export function release(repo: string, tag: string, commands: string[]): void {
  writeFileSync(
    join(repo, "plugin", "commands.json"),
    JSON.stringify(commands),
  );
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "--allow-empty", "-m", tag]);
  git(repo, ["tag", tag]);
  git(repo, ["push", "-q", "origin", `refs/tags/${tag}`]);
}

/** A repository with one release of a small plugin, its release source, and an inventory that maps it. */
export function fixtureRepo(): { repo: string; parity: string } {
  const repo = temp("jig-hub-release-repo-");
  const origin = temp("jig-hub-release-origin-");
  git(origin, ["init", "-q", "--bare"]);
  for (const [path, text] of Object.entries(PLUGIN_FILES)) {
    mkdirSync(join(repo, path, ".."), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, ["init", "-q"]);
  git(repo, ["remote", "add", "origin", origin]);
  release(repo, "v1.0.0", ["alpha"]);
  const parity = temp("jig-hub-release-parity-");
  writeFileSync(
    join(parity, "workflows.json"),
    JSON.stringify({
      workflows: [
        mapped("skill:one", "/jig:one", ["<item> [--dry-run]"]),
        mapped("agent:judge", "judge, the test agent", []),
        mapped("hook:guard", "PreToolUse hook", []),
        mapped("cli:alpha", "jig alpha", ["--flag", "NAME"]),
      ],
    }),
  );
  return { repo, parity };
}

export function capture(
  repo: string,
  parity: string,
  ...mode: string[]
): ReturnType<typeof captureIn> {
  return captureIn(process.env, repo, parity, ...mode);
}

/** `capture` with the child's environment set. */
export function captureIn(
  env: Record<string, string | undefined>,
  repo: string,
  parity: string,
  ...mode: string[]
) {
  const result = Bun.spawnSync(
    ["bun", CAPTURE, ...mode, "--repo", repo, "--parity", parity],
    { cwd: REPO_ROOT, env, stdout: "pipe", stderr: "pipe" },
  );
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}
