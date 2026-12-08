/**
 * Standalone offline single-file dual-theme preview builder for Factory Atoms.
 *
 * Usage:
 *   bun tools/factory-atoms/build-preview.ts [--out <path>] [--theme luminous-studio|jig-paper]
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { buildGlyphDefs } from "./glyphs.ts";
import { SEMANTIC_SCALES, type ThemeId } from "./model.ts";
import { renderFactoryAtoms } from "./render.ts";
import { buildRuntimeScript } from "./runtime.ts";
import { SCENARIOS } from "./scenarios.ts";
import { buildStyles } from "./styles.ts";

const DEFAULT_OUT = ".context/factory-atoms-preview/index.html";
const USAGE =
  "Usage: bun tools/factory-atoms/build-preview.ts [--out <path>] [--theme luminous-studio|jig-paper]";

function buildCatalog(): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const scenario of SCENARIOS) {
    entries[`primary:${scenario.id}`] = scenario.primaryScale;
    for (const scale of SEMANTIC_SCALES) {
      entries[`${scenario.id}|${scale}|0`] = renderFactoryAtoms({
        scenarioId: scenario.id,
        scale,
        theme: "luminous-studio",
        mode: "interactive",
        showPlannedHub: false,
        includeDefs: false,
      });
      if (scenario.id === "S8" || scale === "macro") {
        entries[`${scenario.id}|${scale}|1`] = renderFactoryAtoms({
          scenarioId: scenario.id,
          scale,
          theme: "luminous-studio",
          mode: "interactive",
          showPlannedHub: true,
          includeDefs: false,
        });
      }
    }
  }
  return entries;
}

export function buildPreviewHtml(
  defaultTheme: ThemeId = "luminous-studio",
): string {
  const catalogJson = JSON.stringify(buildCatalog()).replace(/</g, "\\u003c");
  const interactive = renderFactoryAtoms({
    scenarioId: "S7",
    scale: "meso",
    theme: defaultTheme,
    mode: "interactive",
    includeDefs: false,
  });
  const deckEmbed = renderFactoryAtoms({
    scenarioId: "S5",
    scale: "micro",
    theme: defaultTheme,
    mode: "deck-step",
    includeDefs: false,
  });

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Factory Atoms Visualizer — Offline Dual-Theme Preview</title>
  <style>
    body.fav-preview-page {
      margin: 0;
      padding: 24px 18px 48px;
      background: #eceef2;
      color: #1d1d1f;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      font-size: 16px;
      line-height: 1.5;
    }
    body.fav-preview-page[data-preview-theme="jig-paper"] {
      background: light-dark(#e8e4dd, #0d0b09);
      color: light-dark(#251e18, #ebe7e0);
      color-scheme: light dark;
    }
    .fav-preview-stack {
      display: flex;
      flex-direction: column;
      gap: 28px;
      max-width: 1180px;
      margin-inline: auto;
    }
    .fav-preview-head h1 {
      margin: 0;
      font-size: 28px;
      line-height: 1.2;
    }
    .fav-preview-head p {
      margin: 6px 0 0;
      font-size: 15px;
      opacity: 0.85;
    }
    .fav-preview-section-title {
      margin: 0 0 10px;
      font-size: 18px;
      font-weight: 600;
    }
    ${buildStyles()}
  </style>
</head>
<body class="fav-preview-page" data-preview-theme="${defaultTheme}">
  ${buildGlyphDefs()}
  <main class="fav-preview-stack">
    <header class="fav-preview-head">
      <h1>Jig Factory Atoms Visualizer</h1>
      <p>Zero-dependency semantic-zoom preview across Micro, Meso, and Macro scales in Luminous Studio and Jig Paper themes.</p>
    </header>
    <div id="fav-interactive-host">
      ${interactive}
    </div>
    <section aria-label="Deck-step embedding reference">
      <h2 class="fav-preview-section-title">Presenter-Driven Deck-Step Embed (S5 · Micro)</h2>
      ${deckEmbed}
    </section>
  </main>
  <script type="application/json" id="fav-catalog">${catalogJson}</script>
  <script>${buildRuntimeScript()}</script>
</body>
</html>
`;
}

function parseTheme(value: string | undefined): ThemeId {
  if (value === undefined || value === "luminous-studio")
    return "luminous-studio";
  if (value === "jig-paper") return "jig-paper";
  return "luminous-studio";
}

function main(): number {
  const { values } = strictOptions(
    {
      args: Bun.argv.slice(2),
      options: {
        out: { type: "string" },
        theme: { type: "string" },
      },
    },
    USAGE,
  );
  const rawTheme = values.theme;
  if (
    rawTheme !== undefined &&
    rawTheme !== "luminous-studio" &&
    rawTheme !== "jig-paper"
  ) {
    console.error(`Unsupported --theme "${rawTheme}".\n${USAGE}`);
    return 2;
  }
  const outPath = resolve(values.out ?? DEFAULT_OUT);
  mkdirSync(dirname(outPath), { recursive: true });
  const html = buildPreviewHtml(parseTheme(rawTheme));
  writeFileSync(outPath, html, "utf8");
  console.log(
    `Wrote Factory Atoms preview to ${outPath} (${html.length} bytes)`,
  );
  return 0;
}

if (import.meta.main) cli(main);
