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
import { RETIRED_PATHS } from "./layout.ts";

/** What the artifact must not hold, relative to its `plugin/`. */
const EXTRA_ABSENT = ["runtime/scheduler.ts", "runtime/installed-job.ts"];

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

/** References to `retired` from the artifact root, plugin root, or containing file. */
function retiredLauncherReferences(
  text: string,
  file: string,
  retired: string,
): string[] {
  const found = text.includes(retired) ? [retired] : [];
  const pluginRelative = retired.slice("plugin/".length);
  const target = join(artifact, retired);
  const paths = text.matchAll(
    /(?:^|[\s"'`(=])(\$(?:\w+|\{\w+\})\/)?([\w./-]+)/gm,
  );
  for (const [, shellRoot, path] of paths) {
    if (
      path !== undefined &&
      (shellRoot === undefined
        ? path === pluginRelative ||
          (/^\.{1,2}\//.test(path) && resolve(dirname(file), path) === target)
        : join(plugin, path) === target)
    ) {
      found.push(path);
    }
  }
  return found;
}

test.each([
  "runtime/launcher.ts",
  'bun "$PLUGIN_DIR/runtime/launcher.ts"',
  'bun "$PLUGIN_DIR/./runtime/launcher.ts"',
  `bun "\${PLUGIN_DIR}/runtime/launcher.ts"`,
  "plugin/runtime/launcher.ts",
  'import "./launcher.ts"',
  'import "../runtime/launcher.ts"',
])("the retired launcher matcher detects %s", (text) => {
  const file = join(plugin, "runtime", "example.ts");
  expect(
    retiredLauncherReferences(text, file, retiredLauncherPath()),
  ).not.toEqual([]);
});

test.each([
  "runtime/launcher.ts.bak",
  'bun "$PLUGIN_DIR/other/runtime/launcher.ts"',
  'bun "$PLUGIN_DIR/./launcher.ts"',
  'import "../other/launcher.ts"',
])("the retired launcher matcher allows %s", (text) => {
  const file = join(plugin, "runtime", "example.ts");
  expect(retiredLauncherReferences(text, file, retiredLauncherPath())).toEqual(
    [],
  );
});

test("the shipped artifact holds no host command or retired launcher", () => {
  for (const name of RETIRED_PATHS)
    expect(existsSync(join(plugin, name))).toBe(false);
  for (const name of EXTRA_ABSENT)
    expect(existsSync(join(plugin, name))).toBe(false);
});

test("nothing the artifact ships imports a host command's file", () => {
  const gone = new Set(RETIRED_PATHS.map((name) => join(plugin, name)));
  for (const name of EXTRA_ABSENT) gone.add(join(plugin, name));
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
    retiredLauncherReferences(readFileSync(path, "utf8"), path, retired).length
      ? [relative(artifact, path)]
      : [],
  );
  expect(naming).toEqual([]);
});
