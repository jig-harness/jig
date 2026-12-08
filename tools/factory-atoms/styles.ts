/**
 * Host-scoped CSS for Factory Atoms Visualizer (`.fav-root`).
 *
 * Guarantees:
 * - Zero global root selectors, zero viewport-height units, zero external URLs
 * - Dual themes: `luminous-studio` and `jig-paper` (with `light-dark()`)
 * - Strict >= 14px typography floor across HTML and SVG
 * - GPU-composited motion only, scoped `will-change`, complete static rest
 *   frames in `@media print`, `prefers-reduced-motion: reduce`, and no-JS.
 */

export function buildStyles(): string {
  return `
.fav-root,
.fav-root *,
.fav-root *::before,
.fav-root *::after {
  box-sizing: border-box;
}

.fav-root {
  --fav-ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  --fav-ease-in-out: cubic-bezier(0.65, 0, 0.35, 1);
  --fav-spring: cubic-bezier(0.34, 1.56, 0.64, 1);
  --fav-r-shell: 20px;
  --fav-r-card: 15px;
  --fav-r-pill: 999px;
  font-family: var(--fav-font-body);
  font-size: 16px;
  line-height: 1.45;
  color: var(--fav-ink);
  background: var(--fav-bg);
  border: 1px solid var(--fav-hairline-strong);
  border-radius: var(--fav-r-shell);
  padding: 20px;
  width: 100%;
  max-width: 1180px;
  margin-inline: auto;
  font-variant-numeric: tabular-nums;
}

.fav-root[data-theme="luminous-studio"] {
  color-scheme: light;
  --fav-font-display: "Instrument Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --fav-font-body: "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --fav-font-mono: ui-monospace, "SF Mono", Consolas, monospace;
  --fav-bg: #ffffff;
  --fav-surface: #f5f5f7;
  --fav-surface-elevated: #ffffff;
  --fav-hairline: rgba(29, 29, 31, 0.1);
  --fav-hairline-strong: rgba(29, 29, 31, 0.16);
  --fav-ink: #1d1d1f;
  --fav-ink-secondary: #48484b;
  --fav-sapphire: #004ea6;
  --fav-sapphire-tint: #edf4fc;
  --fav-on-sapphire: #ffffff;
  --fav-emerald: #0a5e3b;
  --fav-emerald-tint: #f0faf4;
  --fav-vermilion: #a12014;
  --fav-vermilion-tint: #fdf4f3;
  --fav-on-vermilion: #ffffff;
  --fav-amber: #92400e;
  --fav-amber-tint: #fffbeb;
  --fav-focus: #004ea6;
}

.fav-root[data-theme="jig-paper"] {
  color-scheme: light dark;
  --fav-font-display: "Iowan Old Style", "Palatino Linotype", Georgia, serif;
  --fav-font-body: system-ui, -apple-system, "Segoe UI", Ubuntu, sans-serif;
  --fav-font-mono: ui-monospace, "SF Mono", Consolas, monospace;
  --fav-bg: light-dark(#f9f6f1, #1a1713);
  --fav-surface: light-dark(#f0ece5, #13100d);
  --fav-surface-elevated: light-dark(#fffdfa, #23201c);
  --fav-hairline: light-dark(#d5d0c8, #433f3a);
  --fav-hairline-strong: light-dark(#867f77, #847f78);
  --fav-ink: light-dark(#251e18, #ebe7e0);
  --fav-ink-secondary: light-dark(#59514a, #b8b3ac);
  --fav-sapphire: light-dark(#0267c7, #7dbaff);
  --fav-sapphire-tint: light-dark(#e8f2fc, #162638);
  --fav-on-sapphire: light-dark(#fcfaf6, #0d1620);
  --fav-emerald: light-dark(#1a6444, #82d2a8);
  --fav-emerald-tint: light-dark(#dbf2e4, #1b3427);
  --fav-vermilion: light-dark(#a8201a, #ff9e94);
  --fav-vermilion-tint: light-dark(#fae9e7, #351916);
  --fav-on-vermilion: light-dark(#fcfaf6, #1c0b09);
  --fav-amber: light-dark(#815b1f, #ddc276);
  --fav-amber-tint: light-dark(#f7e8af, #3a2e0a);
  --fav-focus: light-dark(#0267c7, #7dbaff);
}

.fav-root .fav-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px 20px;
  margin-bottom: 14px;
}

.fav-root .fav-title {
  margin: 0;
  font-family: var(--fav-font-display);
  font-size: 24px;
  font-weight: 600;
  line-height: 1.2;
  letter-spacing: -0.02em;
  color: var(--fav-ink);
}

.fav-root .fav-summary {
  margin: 6px 0 0;
  font-size: 15px;
  color: var(--fav-ink-secondary);
  max-width: 78ch;
}

.fav-root .fav-adr-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.fav-root .fav-adr-tag {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: var(--fav-r-pill);
  border: 1px solid var(--fav-hairline-strong);
  background: var(--fav-surface);
  color: var(--fav-ink);
  font-size: 14px;
  font-weight: 600;
}

.fav-root .fav-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px 14px;
  padding: 12px 14px;
  margin-bottom: 14px;
  background: var(--fav-surface);
  border: 1px solid var(--fav-hairline);
  border-radius: var(--fav-r-card);
}

.fav-root .fav-control-group {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.fav-root .fav-control-label {
  font-size: 14px;
  font-weight: 600;
  color: var(--fav-ink-secondary);
  margin-right: 2px;
}

.fav-root .fav-btn,
.fav-root .fav-select {
  font-family: var(--fav-font-body);
  font-size: 14px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--fav-ink);
  background: var(--fav-surface-elevated);
  border: 1px solid var(--fav-hairline-strong);
  border-radius: 10px;
  padding: 7px 12px;
  min-height: 36px;
  cursor: pointer;
  transition: transform 120ms var(--fav-ease-out), opacity 140ms var(--fav-ease-out);
}

.fav-root .fav-btn:hover {
  transform: translateY(-1px);
}

.fav-root .fav-btn:active {
  transform: scale(0.97);
}

.fav-root .fav-btn:focus-visible,
.fav-root .fav-select:focus-visible,
.fav-root .fav-check input:focus-visible,
.fav-root .fav-stage:focus-visible {
  outline: 2px solid var(--fav-focus);
  outline-offset: 2px;
}

.fav-root .fav-btn[aria-pressed="true"] {
  background: var(--fav-sapphire);
  color: var(--fav-on-sapphire);
  border-color: var(--fav-sapphire);
}

.fav-root .fav-btn:disabled {
  opacity: 0.45;
  cursor: default;
  transform: none;
}

.fav-root .fav-check {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 14px;
  font-weight: 500;
  color: var(--fav-ink);
  padding: 4px 8px;
}

.fav-root .fav-step-status {
  font-size: 14px;
  font-weight: 600;
  color: var(--fav-ink);
  padding: 0 4px;
}

.fav-root .fav-stage {
  position: relative;
  background: var(--fav-surface);
  border: 1px solid var(--fav-hairline);
  border-radius: var(--fav-r-card);
  padding: 12px;
  overflow-x: auto;
  overflow-y: hidden;
}

.fav-root .fav-stage-caption {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 4px 4px 10px;
  font-size: 15px;
  color: var(--fav-ink);
}

.fav-root .fav-stage-caption strong {
  font-weight: 600;
}

.fav-root .fav-stage-caption span {
  color: var(--fav-ink-secondary);
}

.fav-root .fav-svg {
  display: block;
  width: 100%;
  min-width: 1008px;
  height: auto;
  border-radius: 12px;
  background: var(--fav-bg);
}

.fav-root .fav-scene {
  transition: opacity 240ms var(--fav-ease-out), transform 260ms var(--fav-ease-out);
}

.fav-root .fav-scene[data-state="future"] {
  opacity: 0;
  pointer-events: none;
  visibility: hidden;
  display: none;
}

.fav-root .fav-scene[data-state="past"] {
  opacity: 0.5;
  display: none;
}

.fav-root .fav-scene[data-state="active"] {
  opacity: 1;
  display: block;
}

.fav-root[data-animating="true"] .fav-ambient-pulse {
  will-change: transform, opacity;
}

.fav-root .fav-ambient-pulse {
  transform-box: fill-box;
  transform-origin: center;
}

.fav-root .fav-inspector {
  margin-top: 14px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}

.fav-root .fav-atom-card {
  background: var(--fav-surface-elevated);
  border: 1px solid var(--fav-hairline);
  border-radius: 12px;
  padding: 12px 14px;
  box-shadow: inset 4px 0 0 0 var(--fav-sapphire);
}

.fav-root .fav-atom-card[data-owner="human"] {
  box-shadow: inset 4px 0 0 0 var(--fav-vermilion);
}

.fav-root .fav-atom-card[data-owner="followup"] {
  box-shadow: inset 4px 0 0 0 var(--fav-emerald);
}

.fav-root .fav-atom-card[data-owner="model"] {
  background: var(--fav-sapphire-tint);
}

.fav-root .fav-atom-card-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--fav-ink);
}

.fav-root .fav-atom-card-meta {
  margin: 4px 0 0;
  font-size: 14px;
  color: var(--fav-ink-secondary);
}

.fav-root .fav-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 18px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--fav-hairline);
  font-size: 14px;
  color: var(--fav-ink-secondary);
}

.fav-root .fav-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.fav-root[data-mode="deck-step"] .fav-interactive-only {
  display: none;
}

.fav-root[data-rest-frame="true"] .fav-ambient-only,
.fav-root:not(.fav-js-ready) .fav-ambient-only {
  opacity: 0;
}

.fav-root:not(.fav-js-ready) .fav-interactive-only {
  display: none;
}

@media (prefers-reduced-motion: reduce) {
  .fav-root *,
  .fav-root *::before,
  .fav-root *::after {
    animation: none !important;
    transition: opacity 120ms linear !important;
  }
  .fav-root .fav-ambient-only {
    opacity: 0 !important;
  }
}

@media print {
  .fav-root {
    border-color: #999999;
    break-inside: avoid;
  }
  .fav-root *,
  .fav-root *::before,
  .fav-root *::after {
    animation: none !important;
    transition: none !important;
    transform: none !important;
  }
  .fav-root .fav-controls,
  .fav-root .fav-ambient-only {
    display: none !important;
  }
  .fav-root .fav-scene[data-rest="true"] {
    display: block !important;
    opacity: 1 !important;
    visibility: visible !important;
  }
  .fav-root .fav-scene:not([data-rest="true"]) {
    display: none !important;
  }
}
`;
}
