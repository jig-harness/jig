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
import { issueSignals } from "../packages/harness/src/skills/do-item/pr-plan.ts";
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
import {
  lintTaxonomyFile,
  type Taxonomy,
} from "../plugin/shared/taxonomy/taxonomy.ts";
import { validDocument } from "./change-areas.ts";

const root = join(import.meta.dir, "..");
const TAXONOMY_PATH = join(root, "label-taxonomy.yaml");
const LABEL = "hub:hardening";
const EXPECTED_COLOR = "C5DEF5";
const EXPECTED_NOTES =
  "Routine hosted-Hub hardening item cleared for unattended Hub pickup. " +
  "Given by hand only to routine hardening issues. " +
  "Never apply to an epic (sub-issues inherit it in Hub priority matching), " +
  "nor to an issue about security, sign-in, rights, storage, workflows, " +
  "releases, or one that needs a person.";

const rawTaxonomy = load(readFileSync(TAXONOMY_PATH, "utf8")) as {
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
const lint = lintTaxonomyFile(TAXONOMY_PATH);
const areaCatalog = loadCatalogFile(join(root, ".config", "change-areas.yaml"));
const fullCatalog = validDocument(root);
const prPolicy = parsePrPolicy(config);
const routingRules = parseRouting(config, parseWorkTypes(config));
const factsForJig = catalogFacts(areaCatalog, [], []);

const isHubLabel = (label: string): boolean =>
  label.trim().toLowerCase().startsWith("hub:");

function requireTaxonomy(): Taxonomy {
  expect(lint.problems).toEqual([]);
  if (lint.taxonomy === null) throw new Error("expected valid taxonomy");
  return lint.taxonomy;
}

function runValidateCli(labels: string[]) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    JIG_CONSUMER_ROOT: root,
  };
  delete env.JIG_OVERLAY;
  return Bun.spawnSync(
    [
      process.execPath,
      join(root, "packages/harness/src/skills/file-issue/validate-labels.ts"),
      "--taxonomy",
      TAXONOMY_PATH,
      "--json",
      ...labels,
    ],
    { cwd: root, env, stdout: "pipe", stderr: "pipe" },
  );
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

  test("hub:hardening carries the exact color, description, and manual-only exclusion rule", () => {
    const hub = rawTaxonomy.categories.find((c) => c.id === "hub");
    const hardening = hub?.labels?.find((l) => l.id === "hardening");
    expect(hardening).toBeDefined();
    if (!hardening) return;
    expect(hardening.color?.toUpperCase()).toBe(EXPECTED_COLOR);
    const normalized = (hardening.notes ?? "").replace(/\s+/g, " ").trim();
    expect(normalized).toBe(EXPECTED_NOTES);
  });

  test("validateLabels accepts hub:hardening, stays silent when omitted, and rejects unknown hub:* slugs", () => {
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

  test("validate-labels CLI accepts hub:hardening, stays silent on omission, and rejects hub:unknown", () => {
    type CliResult = {
      valid: boolean;
      errors: string[];
      warnings: string[];
      missing: string[];
      parsed: { categories: Record<string, string[]> };
    };

    const accepted = runValidateCli(["bug", "small", "area:dispatch", LABEL]);
    expectSpawnExit(accepted, 0);
    const acceptedOut = JSON.parse(accepted.stdout.toString()) as CliResult;
    expect(acceptedOut.valid).toBe(true);
    expect(acceptedOut.errors).toEqual([]);
    expect(acceptedOut.warnings).toEqual([]);
    expect(acceptedOut.parsed.categories.hub).toEqual([LABEL]);

    const omitted = runValidateCli(["bug", "small", "area:dispatch"]);
    expectSpawnExit(omitted, 0);
    const omittedOut = JSON.parse(omitted.stdout.toString()) as CliResult;
    expect(omittedOut.valid).toBe(true);
    expect(omittedOut.errors).toEqual([]);
    expect(omittedOut.warnings).toEqual([]);
    expect(omittedOut.missing).toEqual([]);

    const unknown = runValidateCli([
      "bug",
      "small",
      "area:dispatch",
      "hub:unknown",
    ]);
    expectSpawnExit(unknown, 3);
    const unknownOut = JSON.parse(unknown.stdout.toString()) as CliResult;
    expect(unknownOut.valid).toBe(false);
    expect(unknownOut.errors.some((e) => e.includes("hub:unknown"))).toBe(true);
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

    // Exercise catalog companion derivation directly by requiring the `area`
    // category while keeping the `hub` category intact.
    const requiringArea: Taxonomy = {
      ...taxonomy,
      categories: taxonomy.categories.map((c) =>
        c.id === "area" ? { ...c, required: true } : c,
      ),
    };
    const projectedCatalog = new Map(areaCatalog);
    const hubArea = projectedCatalog.get("package-hub");
    expect(hubArea).toBeDefined();
    if (!hubArea) return;
    projectedCatalog.set("package-hub", {
      ...hubArea,
      labels: [...hubArea.labels, "area:dispatch"],
      trackerLabels: [...hubArea.trackerLabels, "area:dispatch"],
    });

    let catalogRead = false;
    const derived = entryLabels(
      "pr-followup",
      { path: "packages/hub/src/program/pickups.ts" },
      requiringArea,
      () => {
        catalogRead = true;
        return { catalog: projectedCatalog };
      },
      [],
      "chore",
    );
    expect(catalogRead).toBe(true);
    expect("labels" in derived).toBe(true);
    if ("labels" in derived) {
      expect(derived.labels).toContain("area:dispatch");
      expect(derived.labels.filter(isHubLabel)).toEqual([]);
    }
  });

  test("pull-request label policy, base routing, tier routing, and gates stay routine", () => {
    expect(
      policyLabels(config)
        .map(([label]) => label)
        .filter(isHubLabel),
    ).toEqual([]);

    const signalsWithout = issueSignals(prPolicy, ["area:dispatch"]);
    const signalsWith = issueSignals(prPolicy, ["area:dispatch", LABEL]);
    expect(signalsWith).toEqual(signalsWithout);
    expect(signalsWith.labels.map((s) => s.value).filter(isHubLabel)).toEqual(
      [],
    );

    const baseWithout = chooseBase(
      prPolicy.baseRules,
      ["area:dispatch"],
      "main",
    );
    const baseWith = chooseBase(
      prPolicy.baseRules,
      ["area:dispatch", LABEL],
      "main",
    );
    expect(baseWith).toEqual(baseWithout);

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
    const parsedGates = parseGates(section);
    const gatesWithout = resolveGates(parsedGates, ["area:dispatch"], null);
    const gatesWith = resolveGates(parsedGates, ["area:dispatch", LABEL], null);
    expect(gatesWith).toEqual(gatesWithout);
  });
});
