// What a release writes into the plugin's manifests: the version, and nothing
// else; a manifest in which that is not one plain line is refused untouched.
import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BUILD_FILE,
  PLUGIN_MANIFESTS,
  stampPlugin,
  withVersion,
} from "./plugin.ts";

const root = mkdtempSync(join(tmpdir(), "jig-plugin-stamp-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const manifest = (...lines: string[]): string =>
  `{\n${['  "name": "jig"', ...lines].join(",\n")}\n}\n`;
const ONE = '  "version": "0.0.0-dev"';
const NESTED = '  "needs": {\n    "version": "7.0.0"\n  }';

test("only the manifest's own version changes", () => {
  expect(withVersion(manifest(ONE, NESTED), "1.2.3")).toBe(
    manifest('  "version": "1.2.3"', NESTED),
  );
});

test.each([
  ["no version", manifest()],
  ["a version only further in", manifest(NESTED)],
  ["two versions", manifest(ONE, ONE)],
])("a manifest with %s is refused", (_, text) => {
  expect(() => withVersion(text, "1.2.3")).toThrow("does not hold one version");
});

test("a plugin is stamped in both manifests and its build file", () => {
  for (const path of PLUGIN_MANIFESTS) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), manifest(ONE));
  }
  mkdirSync(dirname(join(root, BUILD_FILE)), { recursive: true });
  const commit = "a".repeat(40);
  stampPlugin(root, { version: "1.2.3", commit, changed: false });
  for (const path of PLUGIN_MANIFESTS)
    expect(JSON.parse(readFileSync(join(root, path), "utf8")).version).toBe(
      "1.2.3",
    );
  expect(JSON.parse(readFileSync(join(root, BUILD_FILE), "utf8"))).toEqual({
    version: "1.2.3",
    commit,
    changed: false,
  });
});

test("every manifest the plugin ships is stamped", () => {
  const shipped = new Bun.Glob(".*-plugin/plugin.json").scanSync({
    cwd: join(import.meta.dir, "../../../plugin"),
    dot: true,
  });
  expect([...shipped].sort()).toEqual([...PLUGIN_MANIFESTS].sort());
});
