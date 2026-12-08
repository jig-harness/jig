import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { buildPreviewHtml } from "./build-preview.ts";
import { buildGlyphDefs, GLYPH_IDS } from "./glyphs.ts";
import {
  type ScenarioSpec,
  SEMANTIC_SCALES,
  THEMES,
  validateScenario,
  validateScenarios,
} from "./model.ts";
import { renderFactoryAtoms } from "./render.ts";
import { getScenario, SCENARIOS } from "./scenarios.ts";
import { buildStyles } from "./styles.ts";

function cloneScenario(spec: ScenarioSpec): ScenarioSpec {
  return JSON.parse(JSON.stringify(spec)) as ScenarioSpec;
}

describe("factory-atoms domain model and invariants", () => {
  it("validates all 8 canonical scenarios with zero violations", () => {
    expect(SCENARIOS.map((s) => s.id)).toEqual([
      "S1",
      "S2",
      "S3",
      "S4",
      "S5",
      "S6",
      "S7",
      "S8",
    ]);
    expect(validateScenarios(SCENARIOS)).toEqual([]);
  });

  it("rejects non-human merges and non-exclusive sym-human-hex usage (ADR-0003)", () => {
    const nonHuman = cloneScenario(getScenario("S5"));
    const first = nonHuman.steps[0];
    if (first) (first as { mergeByNonHuman?: boolean }).mergeByNonHuman = true;
    expect(validateScenario(nonHuman).some((v) => v.adr === "ADR-0003")).toBe(
      true,
    );

    const stolenHex = cloneScenario(getScenario("S1"));
    const atom0 = stolenHex.steps[0]?.atoms[0];
    if (atom0) (atom0 as { glyph?: string }).glyph = "sym-human-hex";
    expect(
      validateScenario(stolenHex).some((v) => v.rule === "human-hex-exclusive"),
    ).toBe(true);
  });

  it("rejects unbounded drive rounds and unframed Needs you parks (ADR-0010)", () => {
    const overBudget = cloneScenario(getScenario("S3"));
    const pr0 = overBudget.steps[0]?.prs[0];
    if (pr0) (pr0 as { driveRound: number }).driveRound = 9;
    expect(
      validateScenario(overBudget).some(
        (v) => v.rule === "bounded-drive-rounds",
      ),
    ).toBe(true);

    const unframed = cloneScenario(getScenario("S5"));
    const parked = unframed.steps[0]?.prs[0];
    if (parked) (parked as { parkedReason?: string }).parkedReason = "";
    expect(
      validateScenario(unframed).some((v) => v.rule === "framed-park-reason"),
    ).toBe(true);
  });

  it("rejects direct PR opening from post-merge follow-up (ADR-0013)", () => {
    const directPr = cloneScenario(getScenario("S6"));
    const step1 = directPr.steps[1];
    if (step1)
      (step1 as { followupOpenedPr?: boolean }).followupOpenedPr = true;
    expect(
      validateScenario(directPr).some(
        (v) => v.rule === "followup-never-opens-pr",
      ),
    ).toBe(true);
  });

  it("rejects authoritative Hub commands to hosts (ADR-0016)", () => {
    const hubCmd = cloneScenario(getScenario("S8"));
    const edge = hubCmd.steps[1]?.hubEdges[1];
    if (edge) {
      (edge as { authoritativeCommand: boolean }).authoritativeCommand = true;
    }
    expect(
      validateScenario(hubCmd).some(
        (v) => v.rule === "hub-never-commands-hosts",
      ),
    ).toBe(true);
  });

  it("rejects admitting a blocked issue before its blocker finishes (ADR-0024)", () => {
    const early = cloneScenario(getScenario("S1"));
    const blocked = early.steps[1]?.atoms.find((a) => a.id === "I-3");
    if (blocked) (blocked as { column?: string }).column = "driven";
    expect(
      validateScenario(early).some(
        (v) => v.rule === "blocker-prevents-admission",
      ),
    ).toBe(true);
  });

  it("rejects attaching a deferred finding under an epic parent (ADR-0025)", () => {
    const scoped = cloneScenario(getScenario("S4"));
    const step = scoped.steps[2];
    if (step) {
      (step.links as { from: string; to: string; relation: string }[]).push({
        from: "E-1",
        to: "I-4",
        relation: "parent",
      });
    }
    expect(
      validateScenario(scoped).some((v) => v.rule === "deferred-outside-epic"),
    ).toBe(true);
  });

  it("enforces jig:ready distinct from jig:converged and backed by facts (ADR-0029)", () => {
    const premature = cloneScenario(getScenario("S5"));
    const conv = premature.steps[1]?.prs[0];
    if (conv) (conv.labels as string[]).push("jig:ready");
    expect(
      validateScenario(premature).some(
        (v) => v.rule === "converged-distinct-from-ready",
      ),
    ).toBe(true);

    const fakeReady = cloneScenario(getScenario("S5"));
    const readyPr = fakeReady.steps[2]?.prs[0];
    const firstCheck = readyPr?.checks[0];
    if (firstCheck) (firstCheck as { status: string }).status = "fail";
    expect(
      validateScenario(fakeReady).some((v) => v.rule === "fact-verified-ready"),
    ).toBe(true);
  });
});

describe("factory-atoms glyphs, styles, and rendering contracts", () => {
  it("defines all canonical glyphs including exclusive sym-human-hex", () => {
    const defs = buildGlyphDefs();
    for (const id of GLYPH_IDS) {
      expect(defs).toContain(`id="${id}"`);
    }
  });

  it("enforces host-scoped CSS with zero :root, zero vh, and zero external URLs", () => {
    const css = buildStyles();
    expect(css).not.toMatch(/:root\b/);
    expect(css).not.toMatch(/\d+vh\b/);
    expect(css).not.toMatch(/@import\b/i);
    expect(css).not.toMatch(/https?:\/\//i);
    expect(css).toContain('.fav-root[data-theme="luminous-studio"]');
    expect(css).toContain('.fav-root[data-theme="jig-paper"]');
    expect(css).toContain("light-dark(");
  });

  it("renders all 8 scenarios across all 3 semantic scales and 2 themes cleanly", () => {
    for (const scenario of SCENARIOS) {
      const svgsByScale = new Set<string>();
      for (const scale of SEMANTIC_SCALES) {
        for (const theme of THEMES) {
          const html = renderFactoryAtoms({
            scenarioId: scenario.id,
            scale,
            theme,
            mode: "interactive",
          });
          expect(html).toContain(`data-scenario="${scenario.id}"`);
          expect(html).toContain(`data-scale="${scale}"`);
          expect(html).toContain(`data-theme="${theme}"`);
          expect(html).toContain('data-rest="true"');
          if (theme === "luminous-studio") svgsByScale.add(html);

          for (const match of html.matchAll(/font-size="(\d+(?:\.\d+)?)"/g)) {
            expect(Number(match[1])).toBeGreaterThanOrEqual(14);
          }

          const strippedXmlns = html.replaceAll(
            'xmlns="http://www.w3.org/2000/svg"',
            "",
          );
          expect(strippedXmlns).not.toMatch(/https?:\/\//i);
        }
      }
      expect(svgsByScale.size).toBe(3);
    }
  });

  it("omits playback buttons and play triangles in deck-step mode", () => {
    for (const scenario of SCENARIOS) {
      const html = renderFactoryAtoms({
        scenarioId: scenario.id,
        mode: "deck-step",
      });
      expect(html).toContain('data-mode="deck-step"');
      expect(html).not.toContain("<button");
      expect(html).not.toContain("\u25b6");
    }
  });

  it("references #sym-human-hex only inside data-merge-gate containers", () => {
    const html = buildPreviewHtml("luminous-studio");
    expect(html).not.toContain("\u25b6");
    const uses = [...html.matchAll(/<use[^>]*href="#sym-human-hex"[^>]*>/g)];
    expect(uses.length).toBeGreaterThan(0);
    for (const match of uses) {
      const idx = match.index ?? 0;
      const before = html.slice(Math.max(0, idx - 220), idx);
      expect(before).toContain('data-merge-gate="true"');
    }
  });

  it("builds the offline single-file preview through its CLI", () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-atoms-cli-"));
    const outFile = join(dir, "preview.html");
    try {
      const ok = Bun.spawnSync(
        ["bun", "tools/factory-atoms/build-preview.ts", "--out", outFile],
        { stdout: "pipe", stderr: "pipe" },
      );
      expectSpawnExit(ok, 0, "build-preview CLI");
      expect(existsSync(outFile)).toBe(true);
      const html = readFileSync(outFile, "utf8");
      expect(html).toContain("Jig Factory Atoms Visualizer");
      expect(html).toContain('data-mode="deck-step"');
      expect(html).not.toMatch(/:root\b/);

      const bad = Bun.spawnSync(
        [
          "bun",
          "tools/factory-atoms/build-preview.ts",
          "--theme",
          "unknown-skin",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expectSpawnExit(bad, 2, "build-preview invalid theme");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
