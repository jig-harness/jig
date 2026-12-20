import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatted } from "./format.ts";

const realRoot = join(import.meta.dir, "..", "..");
const scratch: string[] = [];

afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** A package root whose formatter only records each start in a log. */
function stubRoot(): { root: string; log: string } {
  const root = mkdtempSync(join(tmpdir(), "jig-format-stub-"));
  scratch.push(root);
  const log = join(root, "starts.log");
  const pkg = join(root, "node_modules", "@biomejs", "biome");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), '{"name":"@biomejs/biome"}');
  writeFileSync(
    join(pkg, "bin", "biome"),
    `require("node:fs").appendFileSync(${JSON.stringify(log)}, "start\\n");\n`,
  );
  return { root, log };
}

test("many outputs start exactly one formatter process", async () => {
  const { root, log } = stubRoot();
  const outputs = Array.from(
    { length: 40 },
    (_, i) => [`dir/file-${i}.ts`, `export const a${i}=1\n`] as const,
  );
  const result = await formatted(root, outputs);
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["start"]);
  expect([...result.keys()]).toEqual(outputs.map(([name]) => name));
});

test("nothing to format starts no process", async () => {
  const { root, log } = stubRoot();
  const result = await formatted(root, [["a.md", "x  y\n"]]);
  expect(result.get("a.md")).toBe("x  y\n");
  expect(await Bun.file(log).exists()).toBe(false);
});

test("nested ts and json come back formatted, other files untouched, in order", async () => {
  const result = await formatted(realRoot, [
    ["a/b/one.ts", "export const   x=1\n"],
    ["notes.md", "keep   as  is\n"],
    ["two.json", '{"a":1,   "b":[1,2]}\n'],
  ]);
  expect([...result.keys()]).toEqual(["a/b/one.ts", "notes.md", "two.json"]);
  expect(result.get("a/b/one.ts")).toBe("export const x = 1;\n");
  expect(result.get("notes.md")).toBe("keep   as  is\n");
  expect(result.get("two.json")).toBe('{ "a": 1, "b": [1, 2] }\n');
});

test("a file over 1 MiB is still formatted", async () => {
  const value = Array.from({ length: 120_000 }, (_, i) => `v${i}`);
  const text = JSON.stringify(value);
  expect(text.length).toBeGreaterThan(1 << 20);
  const result = await formatted(realRoot, [["big.json", text]]);
  expect(result.get("big.json") === `${JSON.stringify(value, null, 2)}\n`).toBe(
    true,
  );
});

test("a name under a directory the configuration excludes is still formatted", async () => {
  const result = await formatted(realRoot, [
    ["fixtures/one.ts", "export const   x=1\n"],
    ["two.ts", "export const   y=2\n"],
  ]);
  expect(result.get("fixtures/one.ts")).toBe("export const x = 1;\n");
});

test("a syntax error names the file", async () => {
  await expect(
    formatted(realRoot, [["broken/bad.ts", "export const = ;\n"]]),
  ).rejects.toThrow(/bad\.ts/);
});
