/**
 * Pure SVG `<defs>` sprite for Factory Atoms (`24x24`, `1.75` stroke) plus the
 * canonical `#sym-human-hex` double-ring pointed-top hexagon + silhouette
 * reserved exclusively for the Human Merge authority stop-wall (ADR-0003).
 */
import type { GlyphId } from "./model.ts";

export const GLYPH_IDS: readonly GlyphId[] = [
  "sym-human-hex",
  "sym-server-rack",
  "sym-repo-item",
  "sym-owner-script",
  "sym-owner-model",
  "sym-epic",
  "sym-issue",
  "sym-pr",
  "sym-thread",
  "sym-ci-check",
  "sym-followup",
  "sym-hub",
] as const;

/**
 * Emits one hidden inline `<svg>` holding all shared `<symbol>` definitions.
 * Uses CSS custom properties (`--fav-*`) so every glyph adapts cleanly to both
 * `luminous-studio` and `jig-paper` themes without hardcoding polarity.
 */
export function buildGlyphDefs(idPrefix = ""): string {
  const id = (name: GlyphId) => `${idPrefix}${name}`;
  return `<svg class="fav-defs" aria-hidden="true" focusable="false" width="0" height="0" style="position:absolute;width:0;height:0;overflow:hidden;pointer-events:none" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <symbol id="${id("sym-human-hex")}" viewBox="0 0 100 108">
      <polygon points="50,4 93,29 93,79 50,104 7,79 7,29" fill="var(--fav-surface-elevated)" stroke="var(--fav-vermilion)" stroke-width="2.6" stroke-linejoin="round" />
      <polygon points="50,13 85,33.5 85,74.5 50,95 15,74.5 15,33.5" fill="var(--fav-vermilion)" stroke="var(--fav-surface-elevated)" stroke-width="1.5" stroke-linejoin="round" />
      <circle cx="50" cy="44" r="9.5" fill="var(--fav-on-vermilion)" />
      <path d="M 33 72 C 33 60.5, 40.5 55, 50 55 C 59.5 55, 67 60.5, 67 72 Z" fill="var(--fav-on-vermilion)" />
    </symbol>
    <symbol id="${id("sym-server-rack")}" viewBox="0 0 24 24">
      <rect x="2.5" y="3.5" width="19" height="7.2" rx="2.2" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" />
      <circle cx="6.5" cy="7.1" r="1.2" fill="currentColor" />
      <line x1="11.5" y1="7.1" x2="18.2" y2="7.1" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      <rect x="2.5" y="13.3" width="19" height="7.2" rx="2.2" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" />
      <circle cx="6.5" cy="16.9" r="1.2" fill="currentColor" />
      <line x1="11.5" y1="16.9" x2="18.2" y2="16.9" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </symbol>
    <symbol id="${id("sym-repo-item")}" viewBox="0 0 24 24">
      <rect x="2.5" y="3.5" width="19" height="17" rx="4" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" />
      <line x1="6.5" y1="9" x2="17.5" y2="9" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      <line x1="6.5" y1="14.5" x2="12.5" y2="14.5" stroke="var(--fav-ink-secondary)" stroke-width="1.75" stroke-linecap="round" />
      <circle cx="16.8" cy="14.5" r="2" fill="var(--fav-emerald)" />
    </symbol>
    <symbol id="${id("sym-owner-script")}" viewBox="0 0 24 24">
      <rect x="4" y="4" width="16" height="16" rx="4" fill="currentColor" />
      <rect x="8.8" y="8.8" width="6.4" height="6.4" rx="1.4" fill="var(--fav-surface-elevated)" />
    </symbol>
    <symbol id="${id("sym-owner-model")}" viewBox="0 0 24 24">
      <polygon points="12,3 21,12 12,21 3,12" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
      <circle cx="12" cy="12" r="2.5" fill="currentColor" />
    </symbol>
    <symbol id="${id("sym-epic")}" viewBox="0 0 24 24">
      <rect x="3" y="4" width="18" height="5.5" rx="2" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" />
      <path d="M 8 9.5 V 15 M 16 9.5 V 15" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
      <rect x="4" y="15" width="7" height="5" rx="1.6" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" />
      <rect x="13" y="15" width="7" height="5" rx="1.6" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" />
    </symbol>
    <symbol id="${id("sym-issue")}" viewBox="0 0 24 24">
      <circle cx="12" cy="12" r="8.5" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" />
      <circle cx="12" cy="12" r="2.6" fill="currentColor" />
    </symbol>
    <symbol id="${id("sym-pr")}" viewBox="0 0 24 24">
      <circle cx="7" cy="6.5" r="2.4" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" />
      <circle cx="7" cy="17.5" r="2.4" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" />
      <circle cx="17" cy="17.5" r="2.4" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" />
      <path d="M 7 9 V 15 M 17 15 V 10.5 C 17 8, 15 6.5 12.5 6.5 H 9.5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </symbol>
    <symbol id="${id("sym-thread")}" viewBox="0 0 24 24">
      <path d="M 4 5.5 H 20 V 15.5 H 10 L 6 19.5 V 15.5 H 4 Z" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
      <path d="M 8.5 10.5 L 11 12.8 L 15.8 8.2" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </symbol>
    <symbol id="${id("sym-ci-check")}" viewBox="0 0 24 24">
      <path d="M 12 3 L 19.5 6.2 V 12 C 19.5 16.5 16.2 19.8 12 21 C 7.8 19.8 4.5 16.5 4.5 12 V 6.2 Z" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" />
      <path d="M 8.8 12.2 L 11.1 14.5 L 15.5 9.8" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
    </symbol>
    <symbol id="${id("sym-followup")}" viewBox="0 0 24 24">
      <circle cx="12" cy="12" r="8.2" fill="none" stroke="currentColor" stroke-width="1.75" stroke-dasharray="3.5 2.8" />
      <circle cx="12" cy="12" r="2.8" fill="currentColor" />
    </symbol>
    <symbol id="${id("sym-hub")}" viewBox="0 0 24 24">
      <circle cx="12" cy="12" r="4" fill="var(--fav-surface-elevated)" stroke="currentColor" stroke-width="1.75" />
      <circle cx="5" cy="6" r="2" fill="currentColor" />
      <circle cx="19" cy="6" r="2" fill="currentColor" />
      <circle cx="12" cy="19.5" r="2" fill="currentColor" />
      <path d="M 6.8 7.4 L 9 9.3 M 17.2 7.4 L 15 9.3 M 12 16 V 17.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" />
    </symbol>
  </defs>
</svg>`;
}

export function glyphUse(
  glyph: GlyphId,
  x: number,
  y: number,
  width: number,
  height: number,
  color = "currentColor",
  idPrefix = "",
): string {
  return `<use href="#${idPrefix}${glyph}" x="${x}" y="${y}" width="${width}" height="${height}" style="color:${color}" />`;
}
