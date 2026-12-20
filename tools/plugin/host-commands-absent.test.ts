/**
 * The plugin artifact the channels install holds none of the host commands
 * (resource collection, the budget report, install, uninstall, upgrade, doctor
 * and the `jig` command's own entry point): the standalone harness runs them.
 * Nothing the artifact ships imports a file of theirs.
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

let scratch: string;
let plugin: string;
beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-absent-")));
  writeWorkingArtifact(resolve(import.meta.dir, "../.."), join(scratch, "a"));
  plugin = join(scratch, "a", "plugin");
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Every TypeScript file below `directory`. */
function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

test("the shipped artifact holds no host command and no gc directory beyond its startup file", () => {
  for (const name of ABSENT) expect(existsSync(join(plugin, name))).toBe(false);
  // Only the startup file that launcher copies on machines name.
  expect(readdirSync(join(plugin, "gc"))).toEqual(["bunfig.toml"]);
});

test("nothing the artifact ships imports a host command's file", () => {
  const gone = new Set(ABSENT.map((name) => join(plugin, name)));
  const found: string[] = [];
  for (const file of sources(plugin)) {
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
