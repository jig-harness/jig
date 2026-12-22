/**
 * The hosted-hub program's items (label `program:hub-1.0`) land on the
 * integration branch like every other item: its own branch is merged, and a
 * base rule that still named it would send new work to a branch nobody reads.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "../lib/vendor/js-yaml.mjs";
import { chooseBase } from "../plugin/shared/drive/pr-conventions.ts";
import { parsePrPolicy } from "../plugin/shared/drive/pr-policy.ts";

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
  test("an item labelled program:hub-1.0 targets the integration branch", () => {
    const chosen = chooseBase(
      baseRules,
      ["area:gates", "program:hub-1.0"],
      "main",
    );
    expect(chosen.base).toBe("main");
    expect(chosen.rule).toBeNull();
  });

  test("the label taxonomy declares program:hub-1.0, at most one, neither required nor recommended", () => {
    const program = taxonomy.categories.find((c) => c.id === "program");
    expect(program?.prefix).toBe("program:");
    expect(program?.max).toBe(1);
    expect(program?.required).toBeUndefined();
    expect(program?.recommended).toBe(false);
    expect(program?.labels?.map((l) => l.id)).toContain("hub-1.0");
  });
});
