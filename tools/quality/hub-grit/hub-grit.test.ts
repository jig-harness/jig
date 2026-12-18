// The hosted hub's conventions as GritQL rules (README.md here). Each rule
// runs alone against its fixtures: bad.ts must produce exactly the number of
// findings its first line states, good.ts none, so a widened pattern fails
// here before it floods a ratchet and a narrowed one fails before it stops
// catching its breach. The rules in `framework/` depend on the provisional
// framework and are switched off together.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  expectedFindings,
  FIXTURES,
  fixtureFiles,
  ruleFindings,
  ruleNames,
} from "../../../lib/test-helpers/grit-fixtures.ts";

const root = join(import.meta.dir, "..", "..", "..");
const general = import.meta.dir;
const framework = join(import.meta.dir, "framework");

test("the general rules are the conventions the design states", () => {
  expect(ruleNames(general)).toEqual([
    "hub-cli-flag",
    "hub-error-code",
    "hub-field-case",
    "hub-message-kind",
  ]);
});

test("the framework rules are the ones that name the provisional framework", () => {
  expect(ruleNames(framework)).toEqual([
    "hub-route-import-type",
    "hub-viewer-no-server",
  ]);
});

for (const dir of [general, framework]) {
  test(`every rule under ${dir.slice(root.length + 1)} has fixtures`, () => {
    for (const rule of ruleNames(dir))
      expect(fixtureFiles(dir, rule)).toEqual([...FIXTURES]);
  });
  for (const rule of ruleNames(dir))
    for (const fixture of FIXTURES)
      test(`${rule}: ${fixture}`, () => {
        const messages = ruleFindings(dir, rule, fixture);
        expect(messages.length).toBe(
          expectedFindings(join(dir, "fixtures", rule, fixture)),
        );
        // A ratchet counts plugin findings by this tag.
        for (const m of messages)
          expect(m.startsWith(`jig/${rule}: `)).toBe(true);
      });
}

// A rule's message quotes the design sentence it enforces and names the
// design file, so the author sees the convention beside the failure.
test("each rule's message quotes its design sentence and names the file", () => {
  for (const dir of [general, framework])
    for (const rule of ruleNames(dir)) {
      const text = readFileSync(join(dir, `${rule}.grit`), "utf8");
      expect(text).toMatch(/design\/hub-(interfaces|application)\.md/);
      expect(text).toMatch(/message = "jig\/[^"]*“[^”]+”/);
    }
});

// The framework rules can be removed in one change: biome.json lists exactly
// the rule files in framework/, in one run, after every other plugin.
test("biome.json lists the framework rules together and last", () => {
  const biome = JSON.parse(readFileSync(join(root, "biome.json"), "utf8")) as {
    plugins: { path: string }[];
  };
  const paths = biome.plugins.map((p) => p.path);
  const inFramework = paths.filter((p) => p.includes("/hub-grit/framework/"));
  expect(inFramework.map((p) => p.split("/").at(-1)).sort()).toEqual(
    readdirSync(framework)
      .filter((f) => f.endsWith(".grit"))
      .sort(),
  );
  expect(paths.slice(-inFramework.length)).toEqual(inFramework);
  const general = paths.filter(
    (p) => p.includes("/hub-grit/") && !inFramework.includes(p),
  );
  expect(general.length).toBe(4);
});
