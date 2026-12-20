// Every script a text of the plugin asks the standalone harness for is one it
// holds: a misspelt name would otherwise be refused only when an agent runs it.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { scriptCall } from "../../../packages/harness/src/skills/run.ts";

const PLUGIN = join(import.meta.dir, "../../../plugin");
const CALL =
  /standalone-harness\.ts"?(?: --)? skill (?:--cwd "[^"\n]*" )?([a-z-]+) ([\w-]+)/g;

const calls = [...new Bun.Glob("**/*.{md,yml}").scanSync(PLUGIN)].flatMap(
  (file) =>
    [...readFileSync(join(PLUGIN, file), "utf8").matchAll(CALL)].map(
      ([, skill = "", script = ""]) => ({ file, skill, script }),
    ),
);

test("the plugin's texts ask only for scripts the harness holds", async () => {
  expect(new Set(calls.map(({ skill }) => skill)).size).toBeGreaterThan(7);
  const unknown: string[] = [];
  for (const { file, skill, script } of calls)
    if (!(await scriptCall([skill, script])).ok)
      unknown.push(`${file}: ${skill} ${script}`);
  expect(unknown).toEqual([]);
});
