/**
 * The plan catalog (shipped defaults, a machine's file over them, the
 * checks every field passes) and the simulator page: self-contained,
 * theme-aware, its data injection-safe, and computing with the same
 * `simulate.ts` the tests run.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { loadCatalog, parseCatalog } from "../scripts/lib/catalog.ts";
import {
  inlineJson,
  renderSimulator,
  simulatorCode,
} from "../scripts/lib/render.ts";
import * as sim from "../scripts/lib/simulate.ts";
import { testCatalog, weekSnapshot } from "./snapshot-fixture.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "capacity-skill-"));
  roots.push(dir);
  return dir;
}

const OVERRIDE = `
version: 1
plans:
  - id: claude-max
    vendor: Anthropic
    name: Claude Max (ours)
    billing: flat
    price: { amount: 90, currency: USD, source: { url: "https://example.com/p", read_on: "2026-12-01" } }
    tiers: [frontier, mid]
    weekly_tokens: 5000000000
  - id: house-plan
    vendor: House
    name: Own plan
    billing: flat
    price: { amount: null, currency: USD, source: null }
    tiers: [mechanical]
    weekly_tokens: null
accounts:
  claude-a: claude-max
`;

describe("the plan catalog", () => {
  it("ships every price and constraint with the vendor page and the day it was read, and leaves the rest null", () => {
    const catalog = loadCatalog(null);
    if (!catalog.ok) throw new Error(catalog.failure.reason);
    expect(catalog.value.plans.length).toBeGreaterThan(0);
    for (const plan of catalog.value.plans) {
      if (plan.price.amount !== null)
        expect(plan.price.source?.url).toStartWith("https://");
      if (plan.tokenPrices !== null)
        expect(plan.tokenPrices.source.readOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      for (const c of plan.constraints)
        expect(c.source.url).toStartWith("https://");
      // No vendor states weekly tokens: they are left unknown.
      expect(plan.weeklyTokens).toBeNull();
    }
    for (const trap of catalog.value.traps)
      expect(trap.sources.length).toBeGreaterThan(0);
  });

  it("lets a machine's file replace a plan by id, add plans and name each account's plan", () => {
    const dir = scratch();
    const file = join(dir, "capacity-plans.yaml");
    writeFileSync(file, OVERRIDE);
    const catalog = loadCatalog(file);
    if (!catalog.ok) throw new Error(catalog.failure.reason);
    const max = catalog.value.plans.filter((p) => p.id === "claude-max");
    expect(max).toHaveLength(1);
    expect(max[0]).toMatchObject({
      name: "Claude Max (ours)",
      weeklyTokens: 5_000_000_000,
    });
    expect(catalog.value.plans.some((p) => p.id === "house-plan")).toBe(true);
    expect(catalog.value.plans.some((p) => p.id === "claude-pro")).toBe(true);
    expect(catalog.value.accounts).toEqual({ "claude-a": "claude-max" });
    writeFileSync(file, `replace_defaults: true\n${OVERRIDE}`);
    const replaced = loadCatalog(file);
    expect(replaced.ok && replaced.value.plans.map((p) => p.id)).toEqual([
      "claude-max",
      "house-plan",
    ]);
  });

  it("refuses a file whose address is not https, whose price has no source, or whose trap does not compile", () => {
    const bad = [
      OVERRIDE.replace("https://example.com/p", "javascript:alert(1)"),
      OVERRIDE.replace(
        ', source: { url: "https://example.com/p", read_on: "2026-12-01" }',
        "",
      ),
      `version: 1\ntraps:\n  - { id: t, model: "(", plans: [x], text: "t", sources: [] }\n`,
      `version: 2\n`,
    ];
    for (const content of bad)
      expect(
        parseCatalog(content, "/machine/capacity-plans.yaml"),
      ).toMatchObject({
        ok: false,
        failure: { code: "invalid-catalog" },
      });
    const refused = parseCatalog(
      bad[0] as string,
      "/machine/capacity-plans.yaml",
    );
    expect(!refused.ok && refused.failure.reason).toBe(
      "/machine/capacity-plans.yaml: plans[0].price.source.url is missing or does not have the catalog's shape",
    );
  });
});

describe("the simulator page", () => {
  it("is self-contained, theme-aware and fits a phone", () => {
    const page = renderSimulator(weekSnapshot(), testCatalog());
    expect(page).not.toMatch(/<(script|link|img|iframe)[^>]+(src|href)=/i);
    expect(page).not.toMatch(/@import|url\(/);
    expect(page).toContain("prefers-color-scheme: dark");
    expect(page).toContain(':root[data-theme="dark"]');
    expect(page).toContain(
      'name="viewport" content="width=device-width, initial-scale=1"',
    );
    expect(page).not.toContain("localStorage");
    expect(page).not.toContain("/*__");
  });

  it("embeds its data so no value can close the block or open markup", () => {
    const catalog = testCatalog();
    const plan = catalog.plans[0];
    if (plan === undefined) throw new Error("no plan");
    plan.name = "</script><img src=x onerror=alert(1)>";
    const page = renderSimulator(weekSnapshot(), catalog);
    expect(page).not.toContain("</script><img");
    expect(page).not.toContain("<img src=x");
    expect(page.match(/<\/script>/g)).toHaveLength(2);
    expect(inlineJson({ a: "<&> " })).toBe(
      '{"a":"\\u003c\\u0026\\u003e\\u2028"}',
    );
    // The page sets every value as text: no markup sink in its script.
    expect(page).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write/,
    );
  });

  it("computes with the same simulate.ts the tests run", () => {
    const code = simulatorCode();
    const embedded = new Function(
      `${code}\nreturn { simulate, startingMix };`,
    )() as Pick<typeof sim, "simulate" | "startingMix">;
    const snapshot = weekSnapshot();
    const catalog = testCatalog();
    const scenario: sim.Scenario = {
      devMultiplier: 1.75,
      mix: [
        { plan: "flat-all", count: 2 },
        { plan: "flat-mid", count: 1 },
        { plan: "token-glm", count: 1 },
      ],
      budget: 100,
      budgetCurrency: "USD",
      persons: 1,
    };
    expect(embedded.simulate(snapshot, catalog, scenario)).toEqual(
      sim.simulate(snapshot, catalog, scenario),
    );
    expect(embedded.startingMix(snapshot, catalog)).toEqual(
      sim.startingMix(snapshot, catalog),
    );
    expect(renderSimulator(snapshot, catalog)).toContain(code);
  });
});

describe("the skill's script", () => {
  const script = join(import.meta.dir, "..", "scripts", "capacity.ts");
  const run = (...args: string[]) =>
    Bun.spawnSync([process.execPath, "--no-env-file", script, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });

  it("writes the page from a saved report and exits 1 on one that is not a report, 2 on a bad command line", () => {
    const dir = scratch();
    const snapshot = join(dir, "snapshot.json");
    writeFileSync(snapshot, JSON.stringify(weekSnapshot()));
    const out = join(dir, "page.html");
    const written = run(
      "--snapshot",
      snapshot,
      "--catalog",
      join(dir, "absent.yaml"),
      "--out",
      out,
    );
    expectSpawnExit(written, 0);
    expect(written.stdout.toString().trim()).toBe(out);
    expect(readFileSync(out, "utf8")).toContain("capacity-snapshot/v1");
    writeFileSync(snapshot, JSON.stringify({ schema: "capacity-snapshot/v1" }));
    const invalid = run("--snapshot", snapshot, "--out", out);
    expectSpawnExit(invalid, 1);
    expect(invalid.stderr.toString()).toContain(
      "generatedAt is missing or has the wrong shape",
    );
    expectSpawnExit(run("--days", "0"), 2);
    expectSpawnExit(run("--wat"), 2);
  });
});
