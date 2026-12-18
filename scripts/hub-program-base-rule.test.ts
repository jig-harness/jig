/**
 * The repository's own `pull_requests.base_rules`: an item of the hosted-hub
 * program (label `program:hub-1.0`) branches from and targets `hub-1.0`, every
 * other item the integration branch. Checked with the documented matcher
 * rather than a dry run, so it holds before the branch exists on the remote.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "../lib/vendor/js-yaml.mjs";
import { chooseBase } from "../plugin/skills/drive-pr/scripts/lib/pr-conventions.ts";
import { parsePrPolicy } from "../plugin/skills/drive-pr/scripts/lib/pr-policy.ts";

const root = join(import.meta.dir, "..");
const config = load(
  readFileSync(join(root, ".config", "jig.yaml"), "utf8"),
) as Record<string, unknown>;
const taxonomy = load(
  readFileSync(join(root, "label-taxonomy.yaml"), "utf8"),
) as {
  categories: {
    id: string;
    prefix: string;
    max?: number;
    required?: boolean;
    recommended?: boolean;
    labels?: { id: string }[];
  }[];
};
const { baseRules } = parsePrPolicy(config);

describe("hub program base rule", () => {
  test("an item labelled program:hub-1.0 targets hub-1.0, by the first rule", () => {
    const chosen = chooseBase(
      baseRules,
      ["area:gates", "program:hub-1.0"],
      "main",
    );
    expect(chosen.base).toBe("hub-1.0");
    expect(chosen.rule).toEqual({ index: 0, label: "program:hub-1.0" });
  });

  test("an item without the label targets the integration branch", () => {
    const chosen = chooseBase(baseRules, ["area:gates", "bug"], "main");
    expect(chosen.base).toBe("main");
    expect(chosen.rule).toBeNull();
  });

  test("a label that only resembles the program label does not match", () => {
    expect(chooseBase(baseRules, ["program:hub-2.0"], "main").base).toBe(
      "main",
    );
    expect(chooseBase(baseRules, ["hub-1.0"], "main").base).toBe("main");
  });

  test("the label taxonomy declares program:hub-1.0, at most one, not required", () => {
    const program = taxonomy.categories.find((c) => c.id === "program");
    expect(program?.prefix).toBe("program:");
    expect(program?.max).toBe(1);
    expect(program?.required).toBeUndefined();
    expect(program?.recommended).toBeUndefined();
    expect(program?.labels?.map((l) => l.id)).toContain("hub-1.0");
  });
});
