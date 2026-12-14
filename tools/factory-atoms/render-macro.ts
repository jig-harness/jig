/** Macro fleet renderer. Hosts and Hub edges come only from the active step. */
import { glyphUse } from "./glyphs.ts";
import type { HostLane, HubEdge, ScenarioSpec, ScenarioStep } from "./model.ts";
import { clip, esc, txt } from "./render-views.ts";

const HOST_X = [20, 760] as const;

function renderHostCard(x: number, host: HostLane, idPrefix: string): string {
  const worktrees =
    host.activeWorktrees.length > 0 ? host.activeWorktrees.join(", ") : "idle";
  const counts = host.columnCounts;
  const summary = `C:${counts.coming}  P:${counts["picking-up"]}  D:${counts.driven}  N:${counts["needs-you"]}  R:${counts["ready-to-merge"]}  M:${counts.merged}`;
  return `<g data-host="${esc(host.id)}">
    <rect x="${x}" y="126" width="300" height="296" rx="16" fill="var(--fav-surface)" stroke="var(--fav-sapphire)" stroke-width="1.8" />
    ${glyphUse("sym-server-rack", x + 18, 146, 30, 30, "var(--fav-sapphire)", idPrefix)}
    ${txt(x + 56, 168, clip(`${host.name} · ${host.repo}`, 30), { size: 18, weight: 600, display: true })}
    ${txt(x + 18, 198, clip(host.status, 28), { size: 15, weight: 600, fill: "var(--fav-sapphire)" })}
    <rect x="${x + 18}" y="218" width="264" height="80" rx="12" fill="var(--fav-surface-elevated)" stroke="var(--fav-hairline)" stroke-width="1.3" />
    ${glyphUse("sym-repo-item", x + 32, 234, 24, 24, "var(--fav-sapphire)", idPrefix)}
    ${txt(x + 64, 252, "Local worktrees", { size: 16, weight: 600 })}
    ${txt(x + 32, 282, clip(worktrees, 26), { size: 15, fill: "var(--fav-ink-secondary)" })}
    <rect x="${x + 18}" y="314" width="264" height="86" rx="12" fill="var(--fav-surface-elevated)" stroke="var(--fav-hairline)" stroke-width="1.3" />
    ${txt(x + 32, 342, "Local 6-column counts", { size: 15, weight: 600 })}
    ${txt(x + 32, 372, summary, { size: 15, weight: 600, fill: "var(--fav-sapphire)" })}
    ${txt(x + 32, 394, "Autonomous local tick", { size: 15, fill: "var(--fav-ink-secondary)" })}
  </g>`;
}

function renderEmptyHost(x: number, second: boolean): string {
  return `<g data-empty-host="true">
    <rect x="${x}" y="126" width="300" height="296" rx="16" fill="var(--fav-surface)" stroke="var(--fav-hairline)" stroke-width="1.5" stroke-dasharray="6 4" />
    ${txt(x + 150, 264, second ? "No second host in this step" : "No host in this step", { size: 16, weight: 600, fill: "var(--fav-ink-secondary)", anchor: "middle" })}
    ${txt(x + 150, 292, "No fallback host is invented", { size: 15, fill: "var(--fav-ink-secondary)", anchor: "middle" })}
  </g>`;
}

function renderWebhook(edge: HubEdge | undefined): string {
  if (!edge) {
    return `<g data-empty-hub-edge="webhook-to-hub">
      <rect x="356" y="16" width="368" height="68" rx="14" fill="var(--fav-surface)" stroke="var(--fav-hairline)" stroke-width="1.5" stroke-dasharray="6 4" />
      ${txt(540, 56, "No forge webhook edge in this step", { size: 15, fill: "var(--fav-ink-secondary)", anchor: "middle" })}
    </g>`;
  }
  return `<g data-hub-edge="webhook-to-hub">
    <title>${esc(edge.label)}</title>
    <rect x="356" y="16" width="368" height="68" rx="14" fill="var(--fav-surface)" stroke="var(--fav-hairline-strong)" stroke-width="1.5" />
    ${txt(540, 44, "Forge Webhooks (PR, CI & review events)", { size: 16, weight: 600, anchor: "middle", display: true })}
    ${txt(540, 68, clip(edge.label, 44), { size: 15, fill: "var(--fav-sapphire)", anchor: "middle" })}
    <path d="M 540 84 V 142 M 532 132 L 540 142 L 548 132" fill="none" stroke="var(--fav-sapphire)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
  </g>`;
}

function renderHostEdge(edge: HubEdge, hostIndex: number): string {
  const x = HOST_X[hostIndex];
  if (x === undefined) {
    return `<g data-hub-edge="host-to-hub" data-unresolved-edge="true"><title>${esc(edge.label)}</title></g>`;
  }
  const left = hostIndex === 0;
  const path = left
    ? "M 320 250 H 392 M 382 242 L 392 250 L 382 258"
    : "M 760 250 H 688 M 698 242 L 688 250 L 698 258";
  const labelX = left ? 356 : 724;
  const shortLabel = edge.label.split("/")[0]?.trim() || edge.label;
  return `<g data-hub-edge="host-to-hub" data-edge-from="${esc(edge.from)}">
    <title>${esc(edge.label)}</title>
    <path d="${path}" fill="none" stroke="var(--fav-sapphire)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
    ${txt(labelX, 232, clip(shortLabel, 12), { size: 15, weight: 600, fill: "var(--fav-sapphire)", anchor: "middle" })}
  </g>`;
}

export function renderMacroSvg(
  scenario: ScenarioSpec,
  step: ScenarioStep,
  idPrefix: string,
  showPlannedHub: boolean,
): string {
  const webhook = step.hubEdges.find(
    (edge) => edge.direction === "webhook-to-hub",
  );
  const hostEdges = step.hubEdges.filter(
    (edge) => edge.direction === "host-to-hub",
  );
  const plannedEdges = step.hubEdges.filter(
    (edge) => edge.direction === "hub-to-host" && edge.plannedOnly === true,
  );
  const hasHub = step.atoms.some((atom) => atom.kind === "hub");
  const hostCards = HOST_X.map((x, index) => {
    const host = step.hosts[index];
    return host
      ? renderHostCard(x, host, idPrefix)
      : renderEmptyHost(x, index === 1);
  }).join("\n");
  const edgeMarkup = hostEdges
    .map((edge) => {
      const hostIndex = step.hosts.findIndex(
        (host) => host.id === edge.from || host.name === edge.from,
      );
      return renderHostEdge(edge, hostIndex);
    })
    .join("\n");
  const hostEdgeLabels = [...new Set(hostEdges.map((edge) => edge.label))].join(
    " · ",
  );
  const plannedOverlay =
    showPlannedHub && plannedEdges.length > 0
      ? `<g data-planned-hub="true">
        <rect x="392" y="346" width="296" height="68" rx="12" fill="var(--fav-amber-tint)" stroke="var(--fav-amber)" stroke-width="1.6" stroke-dasharray="5 3" />
        ${txt(540, 374, "Planned · non-authoritative", { size: 15, weight: 600, fill: "var(--fav-amber)", anchor: "middle" })}
        ${txt(540, 398, clip(plannedEdges.map((edge) => edge.label).join(" · "), 38), { size: 15, fill: "var(--fav-ink)", anchor: "middle" })}
      </g>`
      : "";
  const hub = hasHub
    ? `<rect x="392" y="148" width="296" height="184" rx="16" fill="var(--fav-sapphire-tint)" stroke="var(--fav-sapphire)" stroke-width="2" />
      ${glyphUse("sym-hub", 518, 164, 44, 44, "var(--fav-sapphire)", idPrefix)}
      <circle class="fav-ambient-pulse fav-ambient-only" cx="668" cy="174" r="8" fill="var(--fav-sapphire)" />
      ${txt(540, 236, "Jig Hub (ADR-0016)", { size: 19, weight: 600, anchor: "middle", display: true })}
      ${txt(540, 264, hostEdgeLabels || "No host reporting edges in this step", { size: 15, weight: 600, fill: "var(--fav-sapphire)", anchor: "middle" })}
      ${txt(540, 290, "Aggregates read-only fleet view", { size: 15, anchor: "middle" })}
      ${txt(540, 316, "Never commands hosts", { size: 16, weight: 600, fill: "var(--fav-vermilion)", anchor: "middle" })}`
    : `<rect x="392" y="148" width="296" height="184" rx="16" fill="var(--fav-surface)" stroke="var(--fav-hairline)" stroke-width="1.5" stroke-dasharray="6 4" />
      ${txt(540, 230, "No Hub atom in this step", { size: 17, weight: 600, fill: "var(--fav-ink-secondary)", anchor: "middle" })}
      ${txt(540, 266, "No Hub state is invented", { size: 15, fill: "var(--fav-ink-secondary)", anchor: "middle" })}`;
  const hostNames = step.hosts.map((host) => host.name);
  const fallback =
    hostNames.length > 0
      ? `${hostNames.join(" + ")} keep dispatching independently if Hub is down.`
      : "No host dispatchers are represented in this step.";

  return `<svg class="fav-svg" viewBox="0 0 1080 540" role="img" aria-label="${esc(`${scenario.id} macro fleet and non-authoritative Hub`)}">
    ${renderWebhook(webhook)}
    ${hostCards}
    ${edgeMarkup}
    ${hub}
    ${plannedOverlay}
    <rect x="20" y="446" width="1040" height="74" rx="14" fill="var(--fav-emerald-tint)" stroke="var(--fav-emerald)" stroke-width="1.8" stroke-dasharray="6 4" />
    ${txt(540, 478, clip(fallback, 104), { size: 16, weight: 600, fill: "var(--fav-emerald)", anchor: "middle" })}
    ${txt(540, 504, "Only scenario-declared edges appear; no authoritative hub-to-host commands are shown.", { size: 15, fill: "var(--fav-ink)", anchor: "middle" })}
  </svg>`;
}
