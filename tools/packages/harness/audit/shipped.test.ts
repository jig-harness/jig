// Scope: the audit's embedded criteria are the plugin's criteria files.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CRITERIA } from "../../../../packages/harness/src/skills/audit/lib/shipped.ts";

const PLUGIN = join(import.meta.dir, "../../../../plugin");

test("the harness embeds every criteria file of the plugin, and no other", () => {
  const files = readdirSync(join(PLUGIN, "skills/audit/criteria"))
    .filter((name) => /^M\d+.*\.yaml$/.test(name))
    .map((name) => `skills/audit/criteria/${name}`);
  expect(files.length).toBeGreaterThan(0);
  expect(CRITERIA.map((each) => each.file).sort()).toEqual(files.sort());
  for (const { file, text } of CRITERIA)
    expect(text).toBe(readFileSync(join(PLUGIN, file), "utf8"));
});
