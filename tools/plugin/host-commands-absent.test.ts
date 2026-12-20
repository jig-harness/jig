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
import { RETIRED_PATHS } from "./layout.ts";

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

test("the shipped artifact holds no host command or retired launcher", () => {
  for (const name of RETIRED_PATHS)
    expect(existsSync(join(plugin, name))).toBe(false);
});

test("nothing the artifact ships imports a host command's file", () => {
  const gone = new Set(RETIRED_PATHS.map((name) => join(plugin, name)));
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
