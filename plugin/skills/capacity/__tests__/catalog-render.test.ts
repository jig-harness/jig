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
import { Window } from "happy-dom";
import type {
  CapacitySnapshot,
  WorkerSpend,
} from "../../../shared/capacity/snapshot.ts";
import { validateSnapshot } from "../../../shared/capacity/validate.ts";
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
    const yaml = parseCatalog(
      "version: [1\nplans: {",
      "/machine/capacity-plans.yaml",
    );
    expect(!yaml.ok && yaml.failure.reason).toMatch(
      /^\/machine\/capacity-plans\.yaml does not read as YAML: .+/,
    );
  });

  it("refuses a catalog named explicitly that does not exist, and passes over a default one that does not", () => {
    const missing = join(scratch(), "absent.yaml");
    expect(loadCatalog(missing).ok).toBe(true);
    expect(loadCatalog(missing, { required: true })).toMatchObject({
      ok: false,
      failure: { reason: `${missing} does not exist` },
    });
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
    expect(page).toContain('<section id="incomplete" class="notice" hidden>');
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

function spend(briefs: number): WorkerSpend {
  return {
    briefs,
    outcomes: { ok: briefs - 1, blocked: 0, failed: 1, timeout: 0, refused: 0 },
    usage: { complete: briefs, partial: 0, unavailable: 0 },
    tokens: { input: 1_000, cacheWrite: null, cacheRead: 500, output: 100 },
    costMicros: 1_500,
    pricedBriefs: briefs,
    wallMs: 60_000,
  };
}

/** The page's worker section once its script has run. */
async function workerSection(snapshot: CapacitySnapshot) {
  const window = new Window({
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
    },
  });
  try {
    window.document.write(renderSimulator(snapshot, testCatalog()));
    await window.happyDOM.waitUntilComplete();
    const d = window.document;
    const text = (id: string) => d.getElementById(id)?.textContent ?? "";
    return {
      hidden: d.getElementById("workers")?.hasAttribute("hidden"),
      tables: d.getElementById("workerTables")?.hasAttribute("hidden"),
      roles: d.getElementById("workerRoles")?.children.length,
      models: text("workerModels"),
      note: text("workersNote"),
    };
  } finally {
    await window.happyDOM.close();
  }
}

describe("the simulator page's worker section", () => {
  const read: CapacitySnapshot = {
    ...weekSnapshot(),
    workers: {
      telemetry: "read",
      total: spend(2),
      roles: [{ role: "scout", ...spend(2) }],
      models: [
        {
          account: "flat-a",
          provider: null,
          model: "kimi-k3",
          tier: null,
          ...spend(2),
        },
      ],
      recordsLeftOut: 0,
    },
  };

  it("stays hidden for a report without one", async () => {
    expect((await workerSection(weekSnapshot())).hidden).toBe(true);
  });

  it("lists each role and model, a total, and an unreported count as a dash", async () => {
    expect(validateSnapshot(read).ok).toBe(true);
    const section = await workerSection(read);
    expect(section.hidden).toBe(false);
    // The role and the total over all roles.
    expect(section.roles).toBe(2);
    expect(section.models).toContain("kimi-k3");
    expect(section.models).toContain("flat-a");
    expect(section.models).toContain("–");
    expect(section.models).toContain("0.0015");
  });

  it("qualifies the briefs and cost as a floor when lines were left out", async () => {
    const w = read.workers;
    if (w?.telemetry !== "read") throw new Error("no section");
    const floor: CapacitySnapshot = {
      ...weekSnapshot(),
      workers: { ...w, recordsLeftOut: 2 },
    };
    expect(validateSnapshot(floor).ok).toBe(true);
    const section = await workerSection(floor);
    expect(section.models).toContain("at least 2");
    expect(section.models).toContain("at least $0.0015");
  });

  it("never reads a nonzero cost as zero", async () => {
    const w = read.workers;
    if (w?.telemetry !== "read") throw new Error("no section");
    const tiny: CapacitySnapshot = {
      ...weekSnapshot(),
      workers: {
        ...w,
        total: { ...w.total, costMicros: 1, pricedBriefs: w.total.briefs },
        roles: w.roles.map((r) => ({
          ...r,
          costMicros: 1,
          pricedBriefs: r.briefs,
        })),
        models: w.models.map((m) => ({
          ...m,
          costMicros: 1,
          pricedBriefs: m.briefs,
        })),
      },
    };
    expect(validateSnapshot(tiny).ok).toBe(true);
    const section = await workerSection(tiny);
    expect(section.models).toContain("$0.000001");
  });

  it("says the spend is unknown when the telemetry did not read", async () => {
    const section = await workerSection({
      ...weekSnapshot(),
      workers: { telemetry: "unreadable" },
    });
    expect(section.hidden).toBe(false);
    expect(section.tables).toBe(true);
    expect(section.note).toContain("did not read");
  });
});

describe("the skill's script", () => {
  const script = join(import.meta.dir, "..", "scripts", "capacity.ts");
  const run = (...args: string[]) =>
    Bun.spawnSync([process.execPath, "--no-env-file", script, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, JIG_HOME: join(scratch(), "jig-home") },
    });

  it("writes the page from a saved report and exits 1 on one that is not a report, 2 on a bad command line", () => {
    const dir = scratch();
    const snapshot = join(dir, "snapshot.json");
    writeFileSync(snapshot, JSON.stringify(weekSnapshot()));
    const out = join(dir, "page.html");
    const written = run("--snapshot", snapshot, "--out", out);
    expectSpawnExit(written, 0);
    const lines = written.stdout.toString().trim().split("\n");
    expect(lines[0]).toStartWith("capacity over the 7 days");
    expect(lines.at(-1)).toBe(out);
    const absent = join(dir, "absent.yaml");
    const named = run(
      "--snapshot",
      snapshot,
      "--catalog",
      absent,
      "--out",
      out,
    );
    expectSpawnExit(named, 1);
    expect(named.stderr.toString()).toContain(`${absent} does not exist`);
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

  it("collects the report once, saves it beside the page and prints its summary", () => {
    const home = scratch();
    const out = join(home, "page", "capacity.html");
    const collected = Bun.spawnSync(
      [process.execPath, "--no-env-file", script, "--days", "2", "--out", out],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOME: home, JIG_HOME: join(home, ".jig") },
      },
    );
    expectSpawnExit(collected, 0);
    const saved = join(home, "page", "snapshot.json");
    const lines = collected.stdout.toString().trim().split("\n");
    expect(lines).toContain(`report: ${saved}`);
    expect(lines.at(-1)).toBe(out);
    const report = JSON.parse(readFileSync(saved, "utf8"));
    expect(report.window.days).toBe(2);
    expect(readFileSync(out, "utf8")).toContain(report.generatedAt);
  });
});
