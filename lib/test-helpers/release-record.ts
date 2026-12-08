/**
 * A release record for a plugin copy, as a test makes one: a git clone, in
 * the shape of the `jig` marketplace the agent tools keep, whose channel
 * commit holds the copy under `plugin/` and records its version in the
 * `Jig-Version` trailer (`tools/plugin/channel.ts` builds the real ones).
 * The launcher checks an installed copy against such a record before it runs
 * anything from the copy, so a test that runs a launcher end to end records
 * the copy it installs.
 */
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "./expect-spawn-exit.ts";
import { writeFakeProgram } from "./fake-program.ts";

/** Claude Code's own bookkeeping at the top of an installed copy; no release holds it. */
const BOOKKEEPING = new Set([".in_use", ".orphaned_at"]);

/** The environment a fixture's git runs in: none of the caller's `GIT_*` variables and no configuration of the machine's own. */
export function gitFixtureEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && !name.toUpperCase().startsWith("GIT_"))
      env[name] = value;
  return {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

/** `git` in `clone` with no configuration of the machine's own, so the commit never needs a signing key or identity. */
function git(clone: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: clone,
    env: {
      ...gitFixtureEnv(),
      GIT_AUTHOR_NAME: "Jig Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Jig Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  expectSpawnExit(result, 0, `git ${args.join(" ")}`);
  return result.stdout.toString().trim();
}

/** The `version` of the plugin copy at `copy`. */
function copyVersionOf(copy: string): string {
  return JSON.parse(
    readFileSync(join(copy, ".claude-plugin", "plugin.json"), "utf8"),
  ).version;
}

/**
 * Commits the files of `copy` into the clone at `clone` (made on first use) as
 * a channel commit for `version` (the copy's own unless given): its `plugin/`
 * folder holds the copy, as the channel holds the plugin as installed.
 * `channel: false` makes a plain source commit with no trailers instead, as a
 * marketplace pinned at a tag or following `main` holds. Returns the commit's id.
 */
export function recordRelease(
  clone: string,
  copy: string,
  version: string = copyVersionOf(copy),
  channel = true,
): string {
  mkdirSync(clone, { recursive: true });
  git(clone, ["init", "--quiet", "--initial-branch=stable"]);
  rmSync(join(clone, "plugin"), { recursive: true, force: true });
  cpSync(copy, join(clone, "plugin"), {
    recursive: true,
    verbatimSymlinks: true,
    filter: (source) => !BOOKKEEPING.has(source.slice(copy.length + 1)),
  });
  // One pack for the files, not a loose object for each.
  git(clone, ["-c", "core.bigFileThreshold=1", "add", "--all", "--force"]);
  git(clone, [
    "commit",
    "--quiet",
    "--allow-empty",
    "--message",
    channel
      ? `Release ${version}\n\nJig-Channel: latest\nJig-Action: promote\nJig-Version: ${version}\nJig-Source: test`
      : `Source commit for ${version}`,
  ]);
  // A test run removes its scratch inside one hook's time limit, so the clone
  // keeps no checked-out files: the launcher reads only its objects.
  rmSync(join(clone, "plugin"), { recursive: true, force: true });
  return git(clone, ["rev-parse", "HEAD"]);
}

/** Gives the plugin copy at `copy` the manifest the launcher reads its version from. */
export function writeManifest(copy: string, version = "1.0.0"): void {
  mkdirSync(join(copy, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(copy, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "jig", version }),
  );
}

/** Sets the version the manifest of the copy at `copy` names, as the release of that version would. */
export function setManifestVersion(copy: string, version: string): void {
  const manifest = join(copy, ".claude-plugin", "plugin.json");
  writeFileSync(
    manifest,
    JSON.stringify({
      ...JSON.parse(readFileSync(manifest, "utf8")),
      version,
    }),
  );
}

/**
 * A fake Claude Code that names the copy `install` evaluates to (a JavaScript
 * expression, which may read files) as the installed plugin, and the clone at
 * `clone` as its `jig` marketplace.
 */
export function writeClaudeFake(
  program: string,
  options: { install: string; clone: string },
): string {
  return writeFakeProgram(
    program,
    `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
if (process.argv.slice(2).join(" ") === "plugin marketplace list --json")
  console.log(JSON.stringify([{ name: "jig", source: "git", installLocation: ${JSON.stringify(options.clone)} }]));
else
  console.log(JSON.stringify([{ id: "jig@jig", scope: "user", installPath: ${options.install} }]));
`,
  );
}

/** A second clone of the marketplace at `from`, with the same history and no files checked out: all the launcher reads. */
export function copyClone(from: string, to: string): void {
  git(from, ["clone", "--quiet", "--no-checkout", "--local", from, to]);
}
