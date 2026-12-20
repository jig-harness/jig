/**
 * The plugin artifact the channels install holds none of the host commands
 * (resource collection, the budget report, install, uninstall, upgrade, doctor
 * and the `jig` command's own entry point) and no part of the retired
 * plugin-cache launcher: the standalone harness runs them. Nothing the
 * artifact ships imports a file of theirs, or names the launcher.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { writeWorkingArtifact } from "./artifact.ts";

/** What the artifact must not hold, relative to its `plugin/`. */
const ABSENT = [
  "jig.ts",
  "budget",
  "gc",
  "runtime/launcher.ts",
  "runtime/released-copy.ts",
  "runtime/scheduler.ts",
  "runtime/installed-job.ts",
  "runtime/verbs.ts",
  "runtime/verb-commands.ts",
  "runtime/doctor.ts",
  "runtime/upgrade.ts",
  "runtime/upgrade-record.ts",
  "runtime/upgrade-stamp.ts",
  "runtime/scheduled-upgrade.ts",
  "runtime/refresh.ts",
  "runtime/job-status.ts",
  "runtime/path-command.ts",
  "runtime/launcher-call.ts",
  "runtime/launcher-files.ts",
  "runtime/codex-hook.ts",
];

const ROOT = resolve(import.meta.dir, "../..");

let scratch: string;
let artifact: string;
let plugin: string;
beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-absent-")));
  artifact = join(scratch, "a");
  writeWorkingArtifact(ROOT, artifact);
  plugin = join(artifact, "plugin");
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Every file below `directory`. */
function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

/** The legacy path the protocol catalog's "Plugin-cache launcher" retirement row names. */
function retiredLauncherPath(): string {
  const row = readFileSync(join(ROOT, "design/hub-protocol/catalog.md"), "utf8")
    .split("\n")
    .find((line) => line.startsWith("| Plugin-cache launcher "));
  const path = /`(plugin\/[^`]+\.ts)`/.exec(row ?? "")?.[1];
  if (path === undefined)
    throw new Error("the catalog has no Plugin-cache launcher row with a path");
  return path;
}

/** References to `retired`, either from the artifact root or relative to `file`. */
function retiredLauncherReferences(file: string, retired: string): string[] {
  const text = readFileSync(file, "utf8");
  const references = text.matchAll(/(?:^|[\s"'`])((?:\.{1,2}\/)[\w./-]+)/gm);
  return [
    ...(text.includes(retired) ? [retired] : []),
    ...[...references]
      .flatMap((match) => (match[1] === undefined ? [] : [match[1]]))
      .filter(
        (reference) =>
          resolve(dirname(file), reference) === join(artifact, retired),
      ),
  ];
}

test("the shipped artifact holds no host command or retired launcher", () => {
  for (const name of ABSENT) expect(existsSync(join(plugin, name))).toBe(false);
});

test("nothing the artifact ships imports a host command's file", () => {
  const gone = new Set(ABSENT.map((name) => join(plugin, name)));
  const found: string[] = [];
  for (const file of files(plugin).filter((path) => path.endsWith(".ts"))) {
    const imports = new Bun.Transpiler({ loader: "ts" })
      .scanImports(readFileSync(file, "utf8").replace(/^#!.*/, ""))
      .map((entry) => entry.path)
      .filter((path) => /^\.{1,2}\//.test(path));
    for (const path of imports) {
      const target = resolve(dirname(file), path);
      if ([...gone].some((g) => target === g || target.startsWith(`${g}/`)))
        found.push(`${relative(plugin, file)} imports ${path}`);
    }
  }
  expect(found).toEqual([]);
});

test("the catalog's retired plugin-cache launcher is absent, and nothing shipped names it", () => {
  const retired = retiredLauncherPath();
  expect(existsSync(join(ROOT, retired))).toBe(false);
  expect(existsSync(join(artifact, retired))).toBe(false);
  const naming = files(artifact).flatMap((path) =>
    retiredLauncherReferences(path, retired).length
      ? [relative(artifact, path)]
      : [],
  );
  expect(naming).toEqual([]);
});
