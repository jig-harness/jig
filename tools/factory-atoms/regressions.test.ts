import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { type PrDetail, type ScenarioSpec, validateScenario } from "./model.ts";
import { renderMacroSvg } from "./render-macro.ts";
import { renderFactoryAtoms } from "./render.ts";
import { getScenario } from "./scenarios.ts";
import { buildStyles } from "./styles.ts";

function cloneScenario(spec: ScenarioSpec): ScenarioSpec {
  return JSON.parse(JSON.stringify(spec)) as ScenarioSpec;
}

function readyPr(spec: ScenarioSpec): PrDetail {
  const pr = spec.steps[2]?.prs[0];
  if (!pr) throw new Error("S5 ready PR fixture is missing");
  return pr;
}

function hasRule(spec: ScenarioSpec, rule: string): boolean {
  return validateScenario(spec).some((violation) => violation.rule === rule);
}

describe("factory-atoms review regressions", () => {
  it("renders only the hosts present in a macro step", () => {
    const html = renderFactoryAtoms({ scenarioId: "S1", scale: "macro" });
    expect(html).toContain('data-host="host-a"');
    expect(html).not.toContain('data-host="host-b"');
    expect(html).toContain('data-empty-host="true"');
  });

  it("renders only the Hub edges declared by each macro step", () => {
    const scenario = getScenario("S8");
    const firstStep = scenario.steps[0];
    const secondStep = scenario.steps[1];
    if (!firstStep || !secondStep)
      throw new Error("S8 step fixtures are missing");
    const first = renderMacroSvg(scenario, firstStep, "", false);
    expect(first).toContain('data-hub-edge="webhook-to-hub"');
    expect(first).not.toContain('data-hub-edge="host-to-hub"');
    expect(first).not.toContain(">report<");

    const second = renderMacroSvg(scenario, secondStep, "", false);
    expect(second).toContain('data-hub-edge="webhook-to-hub"');
    expect(second.match(/data-hub-edge="host-to-hub"/g)).toHaveLength(2);
  });

  it("shows both ADR-0029 readiness routes without making convergence mandatory", () => {
    for (const scenarioId of ["S1", "S5"] as const) {
      const html = renderFactoryAtoms({ scenarioId, scale: "micro" });
      expect(html).toContain("converged drive OR direct facts");
      expect(html).toContain(
        "Both -&gt; fact-verified jig:ready -&gt; Human Merge",
      );
    }
  });

  it("rejects readiness with no check evidence", () => {
    const spec = cloneScenario(getScenario("S5"));
    (readyPr(spec) as { checks: PrDetail["checks"] }).checks = [];
    expect(hasRule(spec, "fact-verified-ready")).toBe(true);
  });

  it("rejects readiness when aggregate CI contradicts the checks", () => {
    const spec = cloneScenario(getScenario("S5"));
    (readyPr(spec) as { ciStatus: string }).ciStatus = "fail";
    expect(hasRule(spec, "fact-verified-ready")).toBe(true);
  });

  it("rejects readiness while conflict facts are unresolved", () => {
    const spec = cloneScenario(getScenario("S5"));
    (readyPr(spec) as { conflictResolved: boolean }).conflictResolved = false;
    expect(hasRule(spec, "fact-verified-ready")).toBe(true);
  });

  it("rejects a deferred thread without its follow-up issue", () => {
    const spec = cloneScenario(getScenario("S4"));
    const deferred = spec.steps[2]?.prs[0]?.threads.find(
      (thread) => thread.outcome === "deferred",
    );
    if (!deferred) throw new Error("S4 deferred thread fixture is missing");
    for (const filedIssueId of [undefined, "   "]) {
      (deferred as { filedIssueId?: string | undefined }).filedIssueId =
        filedIssueId;
      expect(hasRule(spec, "deferred-outside-epic")).toBe(true);
    }
  });

  it("rejects blocks edges with missing endpoints", () => {
    const spec = cloneScenario(getScenario("S1"));
    const step = spec.steps[0];
    if (!step) throw new Error("S1 first step fixture is missing");
    (step as { atoms: ScenarioSpec["steps"][number]["atoms"] }).atoms =
      step.atoms.filter((atom) => atom.id !== "I-1");
    expect(hasRule(spec, "unresolved-blocks-endpoint")).toBe(true);
  });

  it("rejects a blocks edge whose blocked endpoint has no admission state", () => {
    const spec = cloneScenario(getScenario("S1"));
    const blocked = spec.steps[0]?.atoms.find((atom) => atom.id === "I-3");
    if (!blocked) throw new Error("S1 blocked atom fixture is missing");
    delete (blocked as { column?: string }).column;
    expect(hasRule(spec, "unresolved-blocks-endpoint")).toBe(true);
  });

  it("scopes every emitted component selector to the visualizer root", () => {
    const selectors = buildStyles()
      .split("\n")
      .filter((line) => line.trimEnd().endsWith("{"))
      .flatMap((line) =>
        line
          .trim()
          .slice(0, -1)
          .split(",")
          .map((selector) => selector.trim()),
      )
      .filter((selector) => !selector.startsWith("@media"));
    expect(selectors.length).toBeGreaterThan(0);
    for (const selector of selectors) {
      expect(selector.startsWith(".fav-root")).toBe(true);
    }
  });

  it("uses resolvable glossary anchors and leaves scenario counts to the registry", () => {
    const glossary = readFileSync("GLOSSARY.md", "utf8");
    expect(glossary).toContain('<a id="software-factory"></a>');
    expect(glossary).toContain('<a id="line"></a>');
    const readme = readFileSync("tools/factory-atoms/README.md", "utf8");
    expect(readme).not.toMatch(/eight canonical|Eight deterministic/i);
    expect(readme).not.toContain("`S1`–`S8`");
  });
});
