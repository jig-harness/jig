/**
 * The opt-in `hub:hardening` label: declared in `label-taxonomy.yaml` as a
 * closed, non-required, non-recommended category applied by hand only, and
 * never derived automatically by the change-area catalog, deferred-finding
 * label derivation, pull-request label policy, or route/gate derivation.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { load } from "../lib/vendor/js-yaml.mjs";
import {
  parseGates,
  resolveGates,
} from "../packages/harness/src/shared/pickup/gates.ts";
import { validateLabels } from "../packages/harness/src/shared/taxonomy/validate.ts";
import { policyLabels } from "../packages/harness/src/skills/audit/lib/label-fit.ts";
import {
  catalogFacts,
  deriveRoute,
  type RouteFacts,
} from "../packages/harness/src/skills/do-item/determine_route.ts";
import {
  entryLabels,
  lackedBy,
  unfilledGroups,
} from "../packages/harness/src/skills/resolve-review-comments/lib/deferred-labels.ts";
import { loadCatalogFile } from "../plugin/shared/change-areas/change-areas-catalog.ts";
import { trackerProjection } from "../plugin/shared/change-areas/emit.ts";
import { chooseBase } from "../plugin/shared/drive/pr-conventions.ts";
import { parsePrPolicy } from "../plugin/shared/drive/pr-policy.ts";
import { parseRouting } from "../plugin/shared/pickup/routing.ts";
import { parseWorkTypes } from "../plugin/shared/pickup/work-types.ts";
import { lintTaxonomyFile } from "../plugin/shared/taxonomy/taxonomy.ts";
import { validDocument } from "./change-areas.ts";

const root = join(import.meta.dir, "..");
const LABEL = "hub:hardening";
const DESCRIPTION =
  "Routine hosted-Hub hardening item cleared for unattended Hub pickup";
const EXCLUDED_TOPICS = [
  "security",
  "sign-in",
  "rights",
  "storage",
  "workflows",
  "releases",
  "person",
];

const rawTaxonomy = load(
  readFileSync(join(root, "label-taxonomy.yaml"), "utf8"),
) as {
  categories: Array<{
    id: string;
    prefix: string;
    max?: number;
    required?: boolean;
    recommended?: boolean;
    open?: string;
    notes?: string;
    labels?: Array<{ id: string; color?: string; notes?: string }>;
  }>;
};
const config = load(
  readFileSync(join(root, ".config", "jig.yaml"), "utf8"),
) as Record<string, unknown>;
const lint = lintTaxonomyFile(join(root, "label-taxonomy.yaml"));
const areaCatalog = loadCatalogFile(join(root, ".config", "change-areas.yaml"));
const fullCatalog = validDocument(root);
const { baseRules } = parsePrPolicy(config);
const routingRules = parseRouting(config, parseWorkTypes(config));
const factsForJig = catalogFacts(areaCatalog, [], []);

const isHubLabel = (label: string): boolean =>
  label.trim().toLowerCase().startsWith("hub:");

function requireTaxonomy() {
  expect(lint.problems).toEqual([]);
  if (lint.taxonomy === null) throw new Error("expected valid taxonomy");
  return lint.taxonomy;
}

describe("hub:hardening label taxonomy and derivation invariants", () => {
  test("label-taxonomy.yaml declares hub:hardening as closed and optional", () => {
    requireTaxonomy();

    const hub = rawTaxonomy.categories.find((c) => c.id === "hub");
    expect(hub).toBeDefined();
    if (!hub) return;
    expect(hub.prefix).toBe("hub:");
    expect(hub.max).toBe(1);
    expect(hub.required).toBeUndefined();
    expect(hub.recommended).toBe(false);
    expect(hub.open).toBeUndefined();
  });

  test("hub:hardening carries the description, color, and manual-only exclusion rule", () => {
    const hub = rawTaxonomy.categories.find((c) => c.id === "hub");
    const hardening = hub?.labels?.find((l) => l.id === "hardening");
    expect(hardening).toBeDefined();
    if (!hardening) return;
    expect(hardening.color).toMatch(/^[0-9a-fA-F]{6}$/);
    const notes = hardening.notes ?? "";
    expect(notes).toContain(DESCRIPTION);
    const lower = notes.toLowerCase();
    expect(lower).toContain("by hand only");
    expect(lower).toContain("epic");
    expect(lower).toContain("sub-issues inherit it");
    for (const excluded of EXCLUDED_TOPICS) {
      expect(lower).toContain(excluded);
    }
  });

  test("validateLabels accepts hub:hardening, never warns when omitted, and rejects unknown hub:* slugs", () => {
    const taxonomy = requireTaxonomy();
    const facets = { type: "bug", priority: 3, size: "small" };

    const withLabel = validateLabels(
      ["area:dispatch", LABEL],
      taxonomy,
      facets,
    );
    expect(withLabel.valid).toBe(true);
    expect(withLabel.errors).toEqual([]);
    expect(withLabel.warnings).toEqual([]);
    expect(withLabel.parsed.categories.hub).toEqual([LABEL]);

    const withoutLabel = validateLabels(["area:dispatch"], taxonomy, facets);
    expect(withoutLabel.valid).toBe(true);
    expect(withoutLabel.errors).toEqual([]);
    expect(withoutLabel.warnings).toEqual([]);
    expect(withoutLabel.missing).toEqual([]);

    const unknownHub = validateLabels(
      ["area:dispatch", "hub:unknown"],
      taxonomy,
      facets,
    );
    expect(unknownHub.valid).toBe(false);
    expect(unknownHub.errors.some((e) => e.includes("hub:unknown"))).toBe(true);
  });

  test("validate-labels CLI accepts hub:hardening", () => {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        join(root, "packages/harness/src/skills/file-issue/validate-labels.ts"),
        "--json",
        "bug",
        "small",
        "area:dispatch",
        LABEL,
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
      parsed: { categories: Record<string, string[]> };
    };
    expect(out.valid).toBe(true);
    expect(out.parsed.categories.hub).toEqual([LABEL]);
  });

  test("change-area catalog never projects hub:hardening or any hub:* label", () => {
    const fromAreas = [...areaCatalog.values()].flatMap((area) => [
      ...area.labels,
      ...area.trackerLabels,
      ...area.flags,
    ]);
    expect(fromAreas.filter(isHubLabel)).toEqual([]);

    const allSeed = new Set(Object.keys(fullCatalog.areas));
    const projected = trackerProjection(allSeed, fullCatalog);
    expect(projected.labels.filter(isHubLabel)).toEqual([]);
    expect(projected.flags.filter(isHubLabel)).toEqual([]);

    const prLabels = Object.values(fullCatalog.areas).flatMap((area) => {
      const pr = (area as { pr?: { labels?: string[] } }).pr;
      return pr?.labels ?? [];
    });
    expect(prLabels.filter(isHubLabel)).toEqual([]);
  });

  test("deferred-finding label derivation never requires or emits hub:hardening", () => {
    const taxonomy = requireTaxonomy();

    expect(unfilledGroups("pr-followup", taxonomy)).not.toContain("hub");
    expect(lackedBy(["pr-followup"], taxonomy, "chore")).not.toContain("hub");

    for (const path of [
      "packages/hub/src/program/pickups.ts",
      "packages/dispatcher/src/host/config.ts",
      "label-taxonomy.yaml",
    ]) {
      const derived = entryLabels(
        "pr-followup",
        { path },
        taxonomy,
        () => ({ catalog: areaCatalog }),
        [],
        "chore",
      );
      expect("labels" in derived).toBe(true);
      if ("labels" in derived) {
        expect(derived.labels.filter(isHubLabel)).toEqual([]);
      }
    }
  });

  test("pull-request label policy, base routing, tier routing, and gates stay routine", () => {
    expect(
      policyLabels(config)
        .map(([label]) => label)
        .filter(isHubLabel),
    ).toEqual([]);

    const base = chooseBase(baseRules, ["area:dispatch", LABEL], "main");
    expect(base.base).toBe("main");
    expect(base.rule).toBeNull();

    const makeFacts = (labels: string[]): RouteFacts => ({
      agent: "general-purpose",
      type: "bug",
      labels,
      catalog: factsForJig,
      hitl: "hitl",
      knownSizes: ["xs", "small", "medium", "large", "xl"],
      batchSizes: ["xs", "small", "medium"],
      sizes: ["small"],
      runtime: "claude-code",
    });
    const plain = deriveRoute(makeFacts(["area:dispatch"]), routingRules);
    const withHub = deriveRoute(
      makeFacts(["area:dispatch", LABEL]),
      routingRules,
    );
    expect(withHub.tier).toBe(plain.tier);
    expect(withHub.effort).toBe(plain.effort);

    const section = (config.do_item ?? {}) as Record<string, unknown>;
    const gates = resolveGates(parseGates(section), [LABEL], null);
    expect(gates.applied).toEqual([]);
    expect(gates.byPath).toEqual([]);
  });
});
