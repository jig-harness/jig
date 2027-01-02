// The two lists of operations a release is judged by are what the repository
// holds now, and the plugin's own needs are found where they are written.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { operations } from "../../../packages/harness/src/operations.ts";
import { neededIn, operationFiles } from "./operations.ts";

const ROOT = join(import.meta.dir, "../../..");

test("both lists are what the repository holds: bun tools/packages/release/operations.ts writes them", async () => {
  const files = await operationFiles();
  expect(files).toHaveLength(2);
  for (const { path, text } of files)
    expect(readFileSync(join(ROOT, path), "utf8")).toBe(text);
});

test("this plugin needs nothing that this jig lacks", async () => {
  const [, needed] = await operationFiles();
  const { requires } = JSON.parse(needed?.text ?? "") as { requires: string[] };
  const offered = new Set(operations());
  expect(requires.length).toBeGreaterThan(1);
  expect(requires.filter((operation) => !offered.has(operation))).toEqual([]);
});

test("a need is found in a skill's text and in a skill's own code", () => {
  expect(
    neededIn([
      {
        path: "skills/one/SKILL.md",
        text: 'bun "$R/standalone-harness.ts" skill --cwd "$PWD" one first --x',
      },
      { path: "skills/two/go.ts", text: 'skillArgv("two", "second", [])' },
      { path: "skills/one/gates.md", text: "| a | `skill one gate` |" },
      { path: "skills/two/note.md", text: 'skillArgv("two", "text-only")' },
    ]),
  ).toEqual([
    "harness.handshake",
    "skill.one.first",
    "skill.one.gate",
    "skill.two.second",
  ]);
});
