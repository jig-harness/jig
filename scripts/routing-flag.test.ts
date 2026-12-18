/**
 * Jig's own routing-only flag: the label that names an item as complex and
 * nothing else. The taxonomy declares it, `routing.complex_flags` in
 * `.config/jig.yaml` lists it, `determine_route.ts` names it as the reason
 * for the complex tier, and it fires no review, gate or promotion block.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import {
  catalogFacts,
  deriveRoute,
  type RouteFacts,
} from "../plugin/skills/do-item/scripts/determine_route.ts";
import {
  parseGates,
  resolveGates,
} from "../plugin/skills/do-item/scripts/lib/gates.ts";
import { parseRouting } from "../plugin/skills/do-item/scripts/lib/routing.ts";
import { parseWorkTypes } from "../plugin/skills/do-item/scripts/lib/work-types.ts";
import { loadCatalogFile } from "../plugin/skills/drive-pr/scripts/lib/change-areas-catalog.ts";

const root = join(import.meta.dir, "..");
const FLAG = "route-complex";

const read = (path: string): Record<string, unknown> =>
  Bun.YAML.parse(readFileSync(join(root, path), "utf8")) as Record<
    string,
    unknown
  >;
const config = read(".config/jig.yaml");
const taxonomy = read("label-taxonomy.yaml") as {
  flags: Array<{
    id: string;
    fires?: string;
    scope?: string;
    apply_when?: string[];
    do_not_apply_when?: string[];
  }>;
};
const rules = parseRouting(config, parseWorkTypes(config));
const catalog = loadCatalogFile(join(root, ".config/change-areas.yaml"));
const catalogFactsForJig = catalogFacts(catalog, [], []);

const route = (labels: string[], type = "feature", size = "small") =>
  deriveRoute(
    {
      agent: "general-purpose",
      type,
      labels,
      catalog: catalogFactsForJig,
      hitl: "hitl",
      knownSizes: ["xs", "small", "medium", "large", "xl"],
      batchSizes: ["xs", "small", "medium"],
      sizes: [size],
      runtime: "claude-code",
    } satisfies RouteFacts,
    rules,
  );

describe("the routing-only flag", () => {
  test("a small feature carrying it routes complex, naming the flag", () => {
    const withFlag = route([FLAG]);
    expect(withFlag.tier).toBe("complex");
    expect(withFlag.reasons).toContain(
      `tier: complex (routing.complex_flags, for the item's label ${FLAG})`,
    );
  });

  test("the same item without it keeps its type-and-size tier", () => {
    expect(route([]).tier).toBe("standard");
    expect(route([], "task", "xs").tier).toBe("simple");
    expect(route([FLAG], "task", "xs").tier).toBe("complex");
  });

  test("it raises the tier and not the effort", () => {
    const withFlag = route([FLAG]);
    const without = route([]);
    expect(withFlag.effort).toBe(without.effort);
    expect(withFlag.reasons.filter((r) => r.startsWith("effort:"))).toEqual(
      without.reasons.filter((r) => r.startsWith("effort:")),
    );
    expect(
      withFlag.reasons.some((r) => r.includes("routing.raise.flags")),
    ).toBe(false);
  });

  test("the taxonomy says when to apply it and when a sensitivity flag routes complex", () => {
    const flag = taxonomy.flags.find((f) => f.id === FLAG);
    expect(flag).toBeDefined();
    expect(flag?.apply_when).toEqual([
      "the item is hard enough that its pickup should run on the complex tier, whatever its type and size",
    ]);
    expect(flag?.do_not_apply_when).toEqual([
      "a sensitivity flag already routes the item as complex (`security` does); always apply any required sensitivity flags",
    ]);
  });

  test("it resolves no gate and the taxonomy marks it routing-only", () => {
    const section = (config.do_item ?? {}) as Record<string, unknown>;
    const gates = resolveGates(parseGates(section), [FLAG], null);
    expect(gates.applied).toEqual([]);
    expect(gates.byPath).toEqual([]);
    const flag = taxonomy.flags.find((f) => f.id === FLAG);
    expect(flag?.fires).toBe("complex-routing");
  });

  test("no change area declares it as a flag", () => {
    const fold = (label: string) => label.trim().toLowerCase();
    const declared = [...catalog.values()].flatMap((area) => area.flags);
    expect(declared.filter((f) => fold(f) === fold(FLAG))).toEqual([]);
  });

  test("validate-labels accepts it", () => {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        join(root, "plugin/skills/file-issue/scripts/validate-labels.ts"),
        "--json",
        "feature",
        "small",
        "area:dispatch",
        FLAG,
      ],
      {
        cwd: root,
        env: { ...process.env, JIG_CONSUMER_ROOT: root },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(proc, 0);
    const out = JSON.parse(proc.stdout.toString()) as {
      valid: boolean;
      parsed: { flags: string[] };
    };
    expect(out.valid).toBe(true);
    expect(out.parsed.flags).toContain(FLAG);
  });
});
