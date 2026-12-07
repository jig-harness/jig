/**
 * Deterministic pure HTML + SVG renderer for the Factory Atoms Visualizer.
 *
 * Supports both `interactive` mode (semantic scale switcher, scenario picker,
 * step controls, theme switch, Hub planned-overlay toggle, atom inspector) and
 * `deck-step` mode (presenter-driven `data-step` container with ZERO playback
 * buttons and ZERO `▶` glyphs).
 */
import { buildGlyphDefs } from "./glyphs.ts";
import {
  type RenderMode,
  type ScenarioId,
  type ScenarioSpec,
  type ScenarioStep,
  SEMANTIC_SCALES,
  type SemanticScale,
  type ThemeId,
} from "./model.ts";
import { esc, renderMesoSvg, renderMicroSvg } from "./render-views.ts";
import { renderMacroSvg } from "./render-macro.ts";
import { getScenario, resolveScenarioStep, SCENARIOS } from "./scenarios.ts";

export interface RenderOptions {
  readonly scenarioId: ScenarioId;
  readonly scale?: SemanticScale;
  readonly theme?: ThemeId;
  readonly mode?: RenderMode;
  readonly step?: number;
  readonly showPlannedHub?: boolean;
  readonly restFrame?: boolean;
  readonly includeDefs?: boolean;
  readonly idPrefix?: string;
}

function renderScaleSvg(
  scenario: ScenarioSpec,
  step: ScenarioStep,
  scale: SemanticScale,
  idPrefix: string,
  showPlannedHub: boolean,
): string {
  if (scale === "micro") return renderMicroSvg(scenario, step, idPrefix);
  if (scale === "macro")
    return renderMacroSvg(scenario, step, idPrefix, showPlannedHub);
  return renderMesoSvg(scenario, step, idPrefix);
}

function renderAtomInspector(step: ScenarioStep): string {
  const cards = step.atoms
    .map((atom) => {
      const adrText = atom.adr ? ` · ${atom.adr}` : "";
      const colText = atom.column ? ` · ${atom.column}` : "";
      return `<article class="fav-atom-card" data-atom-id="${esc(atom.id)}" data-owner="${atom.owner}">
        <h3 class="fav-atom-card-title">${esc(atom.label)}</h3>
        <p class="fav-atom-card-meta">${esc(atom.detail)} (${esc(atom.owner)}${esc(colText)}${esc(adrText)})</p>
      </article>`;
    })
    .join("\n");
  return `<div class="fav-inspector" aria-label="Active factory atoms">${cards}</div>`;
}

function renderLegend(idPrefix: string): string {
  const icon = (id: string, color: string) =>
    `<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><use href="#${idPrefix}${id}" width="24" height="24" style="color:${color}" /></svg>`;
  return `<div class="fav-legend" aria-label="Ownership legend">
    <span class="fav-legend-item">${icon("sym-owner-script", "var(--fav-sapphire)")} Script enforces</span>
    <span class="fav-legend-item">${icon("sym-owner-model", "var(--fav-sapphire)")} Model decides</span>
    <span class="fav-legend-item" data-merge-gate="true"><svg width="18" height="19" viewBox="0 0 100 108" aria-hidden="true"><use href="#${idPrefix}sym-human-hex" width="100" height="108" /></svg> Human merges (ADR-0003)</span>
    <span class="fav-legend-item">${icon("sym-followup", "var(--fav-emerald)")} Post-merge follow-up (ADR-0013)</span>
  </div>`;
}

function renderInteractiveControls(
  scenario: ScenarioSpec,
  scale: SemanticScale,
  theme: ThemeId,
  stepNum: number,
  showPlannedHub: boolean,
): string {
  const scenarioOptions = SCENARIOS.map(
    (item) =>
      `<option value="${item.id}"${item.id === scenario.id ? " selected" : ""}>${item.id}: ${esc(item.title)}</option>`,
  ).join("");

  const scaleButtons = SEMANTIC_SCALES.map((s) => {
    const label = s === "micro" ? "Micro" : s === "meso" ? "Meso" : "Macro";
    return `<button type="button" class="fav-btn" data-fav-scale="${s}" aria-pressed="${s === scale ? "true" : "false"}">${label}</button>`;
  }).join("");

  const themeLabel =
    theme === "luminous-studio" ? "Luminous Studio" : "Jig Paper";
  const nextTheme: ThemeId =
    theme === "luminous-studio" ? "jig-paper" : "luminous-studio";

  const showPlannedWrap =
    scenario.id === "S8" || scale === "macro"
      ? `<label class="fav-check">
          <input type="checkbox" data-fav-planned-hub${showPlannedHub ? " checked" : ""} />
          <span>Planned Hub overlay (advisory)</span>
        </label>`
      : "";

  return `<div class="fav-controls fav-interactive-only" role="toolbar" aria-label="Factory Atoms controls">
    <label class="fav-control-group">
      <span class="fav-control-label">Scenario</span>
      <select class="fav-select" data-fav-scenario aria-label="Select scenario">${scenarioOptions}</select>
    </label>
    <div class="fav-control-group" role="group" aria-label="Semantic scale">
      <span class="fav-control-label">Scale</span>
      ${scaleButtons}
    </div>
    <div class="fav-control-group" role="group" aria-label="Timeline step">
      <button type="button" class="fav-btn" data-fav-step-prev${stepNum <= 1 ? " disabled" : ""}>Previous</button>
      <span class="fav-step-status" data-fav-step-label>Step ${stepNum} of ${scenario.steps.length}</span>
      <button type="button" class="fav-btn" data-fav-step-next${stepNum >= scenario.steps.length ? " disabled" : ""}>Next</button>
    </div>
    <div class="fav-control-group">
      <button type="button" class="fav-btn" data-fav-theme-toggle data-next-theme="${nextTheme}">Theme: ${themeLabel}</button>
      ${showPlannedWrap}
    </div>
  </div>`;
}

export function renderFactoryAtoms(options: RenderOptions): string {
  const scenario = getScenario(options.scenarioId);
  const scale = options.scale ?? scenario.primaryScale;
  const theme = options.theme ?? "luminous-studio";
  const mode = options.mode ?? "interactive";
  const showPlannedHub = options.showPlannedHub ?? false;
  const idPrefix = options.idPrefix ?? "";
  const activeStep = resolveScenarioStep(scenario, options.step);
  const restStep = resolveScenarioStep(scenario);

  const defs = options.includeDefs === false ? "" : buildGlyphDefs(idPrefix);
  const adrBadges = scenario.adrs
    .map((adr) => `<span class="fav-adr-tag">${adr}</span>`)
    .join("");

  const scenes = scenario.steps
    .map((step) => {
      const state =
        step.step === activeStep.step
          ? "active"
          : step.step < activeStep.step
            ? "past"
            : "future";
      const isRest = step.step === restStep.step;
      return `<div class="fav-scene" data-step="${step.step}" data-state="${state}" data-rest="${isRest ? "true" : "false"}">
        <div class="fav-stage-caption">
          <strong>Step ${step.step}: ${esc(step.title)}</strong>
          <span>${esc(step.caption)}</span>
        </div>
        ${renderScaleSvg(scenario, step, scale, idPrefix, showPlannedHub)}
        ${mode === "interactive" ? renderAtomInspector(step) : ""}
      </div>`;
    })
    .join("\n");

  const controls =
    mode === "interactive"
      ? renderInteractiveControls(
          scenario,
          scale,
          theme,
          activeStep.step,
          showPlannedHub,
        )
      : "";

  const tracksJson = esc(JSON.stringify(scenario.waapiTracks));

  return `${defs}
<section class="fav-root" data-scenario="${scenario.id}" data-scale="${scale}" data-theme="${theme}" data-mode="${mode}" data-step="${activeStep.step}" data-total-steps="${scenario.steps.length}" data-rest-step="${restStep.step}" data-planned-hub="${showPlannedHub ? "true" : "false"}" data-rest-frame="${options.restFrame ? "true" : "false"}" data-waapi-tracks="${tracksJson}">
  <header class="fav-header">
    <div>
      <h2 class="fav-title">${scenario.id} · ${esc(scenario.title)}</h2>
      <p class="fav-summary">${esc(scenario.summary)}</p>
    </div>
    <div class="fav-adr-list" aria-label="Architecture decisions">${adrBadges}</div>
  </header>
  ${controls}
  <div class="fav-stage" role="region" aria-label="Factory diagram; scroll horizontally on narrow screens" tabindex="0">
    ${scenes}
  </div>
  ${renderLegend(idPrefix)}
</section>`;
}
