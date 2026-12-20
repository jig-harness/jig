// The shipping plugin stays independently usable: its artifact is written
// outside the checkout with no `packages/` beside it, it runs there, and
// nothing in `plugin/` names a workspace package.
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
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { writeWorkingArtifact } from "../plugin/artifact.ts";
import { listPackages } from "./evidence.ts";

const root = join(import.meta.dirname, "..", "..");

let scratch: string;
let artifact: string;
beforeAll(() => {
  scratch = realpathSync.native(
    mkdtempSync(join(tmpdir(), "jig-plugin-alone-")),
  );
  artifact = join(scratch, "artifact");
  writeWorkingArtifact(root, artifact);
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("the artifact holds no workspace package and no tool of this check", () => {
  expect(existsSync(join(artifact, "plugin"))).toBe(true);
  expect(existsSync(join(artifact, "packages"))).toBe(false);
  expect(existsSync(join(artifact, "packages", "turbo.json"))).toBe(false);
  expect(existsSync(join(artifact, "node_modules"))).toBe(false);
});

test("the plugin runs from the copy with no packages/ and no node_modules", () => {
  const run = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      join(artifact, "plugin", "runtime", "standalone-harness.ts"),
      "--",
      "--",
      "--help",
    ],
    {
      cwd: artifact,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: join(scratch, "home"),
        JIG_HOME: join(scratch, "jig-home"),
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
      killSignal: "SIGKILL",
    },
  );
  // With no installation the launcher refuses by name, which shows it ran
  // from the copy and found everything it imports there.
  expectSpawnExit(run, 4, "the launcher from the copy");
  expect(run.stderr.toString()).toContain("version-incompatible");
});

/** Whether a path (with either separator) is a test, a fixture or a dependency. */
const isTestSupport = (file: string): boolean =>
  /(^|\/)(__tests__|fixtures|node_modules)\//.test(file.replaceAll("\\", "/"));

test("test support is recognised with either path separator", () => {
  expect(isTestSupport("shared/fixtures/a.ts")).toBe(true);
  expect(isTestSupport("shared\\fixtures\\a.ts")).toBe(true);
  expect(isTestSupport("shared\\__tests__\\a.ts")).toBe(true);
  expect(isTestSupport("shared\\fixture.ts")).toBe(false);
});

/**
 * Files GitHub reads from Jig's whole repository at a ref, never from an
 * installed plugin: the composite action runs the changelog commands'
 * sources beside it there, so it alone may name their place.
 */
const REPOSITORY_ONLY = new Set(["skills/changelog/action.yml"]);

/** The plugin's shipped text files, by path under plugin/. */
function shippedText(): [string, string][] {
  const base = join(root, "plugin");
  return (
    readdirSync(base, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.(ts|mts|js|mjs|json|md|ya?ml|sh|ps1)$/.test(file))
      // Tests and fixtures describe other repositories' layouts.
      .filter((file) => !isTestSupport(file))
      .filter((file) => !REPOSITORY_ONLY.has(file.replaceAll("\\", "/")))
      .map((file) => [file, readFileSync(join(base, file), "utf8")])
  );
}

/** A link to a file of Jig's repository on GitHub, which opens from any copy of the plugin. */
const REPOSITORY_LINK =
  /https:\/\/github\.com\/jig-harness\/jig\/(?:blob|tree)\/[^\s)]*/g;

/** What in `text` refers to the workspace: a package name, a package directory, an import. */
function references(text: string, needles: string[]): string[] {
  const local = text.replace(REPOSITORY_LINK, "");
  const found = needles.filter((needle) => local.includes(needle));
  return /from\s+["'](\.\.\/)+packages\//.test(text)
    ? [...found, "an import from packages/"]
    : found;
}

test("the reference scan sees a package name, a directory and an import", () => {
  const needles = ["@jig/app", "packages/app/"];
  expect(references('import "@jig/app";', needles)).toEqual(["@jig/app"]);
  expect(references("see packages/app/src", needles)).toEqual([
    "packages/app/",
  ]);
  expect(references('import x from "../../packages/y.ts";', needles)).toEqual([
    "an import from packages/",
  ]);
  expect(references("nothing here", needles)).toEqual([]);
  const link =
    "[app](https://github.com/jig-harness/jig/tree/main/packages/app/src)";
  expect(references(link, needles)).toEqual([]);
  expect(references(`${link} in packages/app/src`, needles)).toEqual([
    "packages/app/",
  ]);
});

test("nothing in plugin/ names a workspace package or imports from packages/", () => {
  const packages = listPackages(root);
  expect(packages.length).toBeGreaterThan(0);
  const needles = packages.flatMap((p) => [p.name, `${p.dir}/`]);
  const files = shippedText();
  expect(files.length).toBeGreaterThan(100);
  const offenders = files.flatMap(([file, text]) =>
    references(text, needles).map((what) => `${file}: ${what}`),
  );
  expect(offenders).toEqual([]);
});
