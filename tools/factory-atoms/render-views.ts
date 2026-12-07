/**
 * Semantic-scale SVG renderers (Micro, Meso, Macro) for Factory Atoms.
 *
 * Every view uses normalized native `viewBox` coordinates (zero `matrix()`
 * wrappers), enforces SVG `font-size >= 15` so scaled text stays `>= 14px`,
 * and reserves `#sym-human-hex` exclusively for the Human Merge stop-wall.
 */
import { glyphUse } from "./glyphs.ts";
import {
  BOARD_COLUMNS,
  type CiStatus,
  type HostLane,
  type OwnerKind,
  type PrDetail,
  type ScenarioSpec,
  type ScenarioStep,
  type ThreadOutcome,
} from "./model.ts";

export function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function txt(
  x: number,
  y: number,
  text: string,
  opts: {
    size?: number;
    weight?: number;
    fill?: string;
    anchor?: "start" | "middle" | "end";
    display?: boolean;
  } = {},
): string {
  const size = Math.max(15, opts.size ?? 16);
  const fam = opts.display ? "var(--fav-font-display)" : "var(--fav-font-body)";
  const fill = opts.fill ?? "var(--fav-ink)";
  const anchor = opts.anchor ?? "start";
  return `<text x="${x}" y="${y}" font-family="${fam}" font-size="${size}" font-weight="${opts.weight ?? 500}" fill="${fill}" text-anchor="${anchor}">${esc(text)}</text>`;
}

function ownerStroke(owner: OwnerKind): {
  stroke: string;
  fill: string;
  dash: string;
} {
  if (owner === "human")
    return {
      stroke: "var(--fav-vermilion)",
      fill: "var(--fav-vermilion-tint)",
      dash: "",
    };
  if (owner === "followup")
    return {
      stroke: "var(--fav-emerald)",
      fill: "var(--fav-emerald-tint)",
      dash: ' stroke-dasharray="5 3"',
    };
  if (owner === "model")
    return {
      stroke: "var(--fav-sapphire)",
      fill: "var(--fav-sapphire-tint)",
      dash: ' stroke-dasharray="5 3"',
    };
  return {
    stroke: "var(--fav-sapphire)",
    fill: "var(--fav-surface-elevated)",
    dash: "",
  };
}

function ciColor(status: CiStatus): string {
  if (status === "pass") return "var(--fav-emerald)";
  if (status === "fail") return "var(--fav-vermilion)";
  if (status === "fixing") return "var(--fav-amber)";
  return "var(--fav-ink-secondary)";
}

function outcomeColor(outcome: ThreadOutcome): string {
  if (outcome === "accepted") return "var(--fav-emerald)";
  if (outcome === "deferred") return "var(--fav-sapphire)";
  if (outcome === "rejected" || outcome === "open")
    return "var(--fav-vermilion)";
  if (outcome === "wont-fix") return "var(--fav-amber)";
  return "var(--fav-ink-secondary)";
}

function renderMicroFallback(step: ScenarioStep, idPrefix: string): string {
  const rows = step.atoms
    .slice(0, 4)
    .map((a, idx) => {
      const y = 148 + idx * 66;
      const st = ownerStroke(a.owner);
      const glyph =
        a.glyph && a.glyph !== "sym-human-hex" ? a.glyph : "sym-repo-item";
      return `<g><rect x="44" y="${y}" width="992" height="54" rx="12" fill="${st.fill}" stroke="${st.stroke}" stroke-width="1.6"${st.dash} />${glyphUse(glyph, 58, y + 15, 24, 24, st.stroke, idPrefix)}${txt(94, y + 26, clip(a.label, 38), { size: 17, weight: 600 })}${txt(94, y + 46, clip(a.detail, 64), { size: 15, fill: "var(--fav-ink-secondary)" })}${txt(1018, y + 33, a.badge ?? a.owner, { size: 15, weight: 600, fill: st.stroke, anchor: "end" })}</g>`;
    })
    .join("\n");
  return `<svg class="fav-svg" viewBox="0 0 1080 540" role="img" aria-label="${esc(step.title)}">
    <rect x="20" y="20" width="1040" height="86" rx="16" fill="var(--fav-surface)" stroke="var(--fav-hairline-strong)" stroke-width="1.5" />
    ${glyphUse("sym-repo-item", 40, 44, 34, 34, "var(--fav-sapphire)", idPrefix)}
    ${txt(88, 57, clip(step.title, 48), { size: 20, weight: 600, display: true })}
    ${txt(88, 84, clip(step.caption, 86), { size: 15, fill: "var(--fav-ink-secondary)" })}
    <circle class="fav-ambient-pulse fav-ambient-only" cx="1028" cy="62" r="8" fill="var(--fav-sapphire)" />
    ${rows}
    <rect x="20" y="438" width="1040" height="82" rx="16" fill="var(--fav-surface)" stroke="var(--fav-hairline)" stroke-width="1.5" />
    ${txt(44, 486, "Pre-PR isolation -> bounded drive-pr -> fact-verified readiness -> Human Merge", { size: 16, weight: 600 })}
    <line x1="948" y1="448" x2="948" y2="510" stroke="var(--fav-vermilion)" stroke-width="4" stroke-linecap="round" />
    <g data-merge-gate="true">${glyphUse("sym-human-hex", 968, 452, 50, 54, "var(--fav-vermilion)", idPrefix)}</g>
  </svg>`;
}

export function renderMicroSvg(
  scenario: ScenarioSpec,
  step: ScenarioStep,
  idPrefix: string,
): string {
  const pr: PrDetail | undefined = step.prs[0];
  if (!pr) return renderMicroFallback(step, idPrefix);

  const stageLabel = pr.labels.includes("jig:ready")
    ? "jig:ready"
    : pr.labels.includes("jig:converged")
      ? "jig:converged"
      : pr.stage;

  const checkRows = pr.checks
    .slice(0, 4)
    .map((c, idx) => {
      const y = 178 + idx * 46;
      const col = ciColor(c.status);
      return `<g><rect x="40" y="${y}" width="448" height="38" rx="10" fill="var(--fav-surface-elevated)" stroke="var(--fav-hairline)" stroke-width="1.2" /><circle cx="62" cy="${y + 19}" r="6" fill="${col}" />${txt(80, y + 24, clip(c.name, 26), { size: 16, weight: 600 })}${txt(472, y + 24, c.status, { size: 15, weight: 600, fill: col, anchor: "end" })}</g>`;
    })
    .join("\n");

  const conflictText = pr.hasConflict
    ? "Base drift: resolve-conflicts active"
    : pr.conflictResolved
      ? "Base branch: clean (no conflicts)"
      : "Base branch: awaiting check";
  const conflictCol = pr.hasConflict
    ? "var(--fav-amber)"
    : "var(--fav-emerald)";

  const threadRows = pr.threads
    .slice(0, 5)
    .map((t, idx) => {
      const y = 174 + idx * 45;
      const col = outcomeColor(t.outcome);
      const tag =
        t.outcome === "deferred" && t.filedIssueId
          ? `deferred -> ${t.filedIssueId}`
          : t.outcome;
      return `<g><rect x="548" y="${y}" width="490" height="38" rx="10" fill="var(--fav-surface-elevated)" stroke="var(--fav-hairline)" stroke-width="1.2" />${txt(564, y + 24, `${t.id}: ${clip(t.summary, 28)}`, { size: 15, weight: 500 })}${txt(1024, y + 24, tag, { size: 15, weight: 600, fill: col, anchor: "end" })}</g>`;
    })
    .join("\n");

  const parkedBox = pr.parkedReason
    ? `<rect x="548" y="340" width="490" height="62" rx="12" fill="var(--fav-vermilion-tint)" stroke="var(--fav-vermilion)" stroke-width="1.8" />
       ${txt(566, 366, "Framed park · Needs you (ADR-0010)", { size: 16, weight: 600, fill: "var(--fav-vermilion)" })}
       ${txt(566, 390, clip(pr.parkedReason, 48), { size: 15, fill: "var(--fav-ink)" })}`
    : pr.threads.length === 0
      ? `<rect x="548" y="182" width="490" height="90" rx="12" fill="var(--fav-surface-elevated)" stroke="var(--fav-hairline)" stroke-width="1.4" stroke-dasharray="5 4" />
         ${txt(568, 220, "No open review threads in this step", { size: 16, weight: 600 })}
         ${txt(568, 248, "Threads settle into accepted, rejected, wont-fix, deferred, or moot.", { size: 15, fill: "var(--fav-ink-secondary)" })}`
      : "";

  const readyCol =
    pr.stage === "ready" ? "var(--fav-emerald)" : "var(--fav-sapphire)";
  const convergedCol =
    pr.stage === "converged" || pr.stage === "ready"
      ? "var(--fav-emerald)"
      : "var(--fav-ink-secondary)";

  return `<svg class="fav-svg" viewBox="0 0 1080 540" role="img" aria-label="${esc(`${scenario.id} micro view: ${pr.id} ${pr.title}`)}">
    <rect x="20" y="18" width="1040" height="86" rx="16" fill="var(--fav-surface)" stroke="var(--fav-sapphire)" stroke-width="1.8" />
    ${glyphUse("sym-pr", 40, 40, 36, 36, "var(--fav-sapphire)", idPrefix)}
    ${txt(90, 54, `${pr.id} · ${clip(pr.title, 34)}`, { size: 20, weight: 600, display: true })}
    ${txt(90, 82, `Issue ${pr.issueId} · ${pr.worktree} · ${pr.host}`, { size: 16, fill: "var(--fav-ink-secondary)" })}
    <rect x="688" y="38" width="152" height="40" rx="10" fill="var(--fav-surface-elevated)" stroke="var(--fav-hairline-strong)" stroke-width="1.4" />
    ${txt(764, 63, `Round ${pr.driveRound} / ${pr.maxRounds}`, { size: 16, weight: 600, anchor: "middle" })}
    <rect x="854" y="38" width="150" height="40" rx="10" fill="var(--fav-sapphire-tint)" stroke="var(--fav-sapphire)" stroke-width="1.6" />
    ${txt(929, 63, clip(stageLabel, 14), { size: 16, weight: 600, fill: "var(--fav-sapphire)", anchor: "middle" })}
    <circle class="fav-ambient-pulse fav-ambient-only" cx="1032" cy="58" r="8" fill="var(--fav-sapphire)" />

    <rect x="20" y="122" width="490" height="298" rx="16" fill="var(--fav-surface)" stroke="var(--fav-hairline)" stroke-width="1.4" />
    ${glyphUse("sym-ci-check", 40, 138, 24, 24, "var(--fav-sapphire)", idPrefix)}
    ${txt(74, 156, "Automated CI Checks & Base Hygiene", { size: 17, weight: 600, display: true })}
    ${checkRows}
    <rect x="40" y="366" width="448" height="38" rx="10" fill="var(--fav-surface-elevated)" stroke="${conflictCol}" stroke-width="1.5" />
    ${txt(56, 391, conflictText, { size: 15, weight: 600, fill: conflictCol })}

    <rect x="528" y="122" width="532" height="298" rx="16" fill="var(--fav-surface)" stroke="var(--fav-hairline)" stroke-width="1.4" />
    ${glyphUse("sym-thread", 548, 138, 24, 24, "var(--fav-sapphire)", idPrefix)}
    ${txt(582, 156, "Review Threads & Decision Park", { size: 17, weight: 600, display: true })}
    ${threadRows}
    ${parkedBox}

    <rect x="20" y="438" width="1040" height="82" rx="16" fill="var(--fav-surface)" stroke="var(--fav-hairline-strong)" stroke-width="1.5" />
    ${txt(44, 474, "Readiness chain (ADR-0029 & ADR-0003)", { size: 15, weight: 600, fill: "var(--fav-ink-secondary)" })}
    ${txt(44, 500, "drive-pr  ->", { size: 16, weight: 600, fill: "var(--fav-sapphire)" })}
    ${txt(162, 500, "jig:converged  ->", { size: 16, weight: 600, fill: convergedCol })}
    ${txt(324, 500, "fact-verified jig:ready  ->", { size: 16, weight: 600, fill: readyCol })}
    ${txt(560, 500, "Stops at Human Merge", { size: 16, weight: 600, fill: "var(--fav-vermilion)" })}
    <line x1="948" y1="448" x2="948" y2="510" stroke="var(--fav-vermilion)" stroke-width="4" stroke-linecap="round" />
    <g data-merge-gate="true">${glyphUse("sym-human-hex", 968, 452, 50, 54, "var(--fav-vermilion)", idPrefix)}</g>
  </svg>`;
}

export function renderMesoSvg(
  scenario: ScenarioSpec,
  step: ScenarioStep,
  idPrefix: string,
): string {
  const hostInfo = step.hosts[0];
  const colPositions = [20, 192, 364, 536, 708, 900];
  const colW = 160;

  const lanes = BOARD_COLUMNS.map((col, idx) => {
    const x = colPositions[idx] ?? 20;
    const items = step.atoms.filter(
      (a) => a.column === col.id && a.kind !== "merge-gate",
    );
    const cards = items
      .slice(0, 3)
      .map((a, i) => {
        const cy = 122 + i * 92;
        const st = ownerStroke(a.owner);
        const g =
          a.glyph && a.glyph !== "sym-human-hex" ? a.glyph : "sym-issue";
        const shortId = a.label.split(" · ")[0] ?? a.label;
        const shortSub = a.label.split(" · ")[1] ?? a.detail;
        return `<g>
          <rect x="${x + 8}" y="${cy}" width="${colW - 16}" height="82" rx="12" fill="${st.fill}" stroke="${st.stroke}" stroke-width="1.6"${st.dash} />
          ${glyphUse(g, x + 16, cy + 10, 20, 20, st.stroke, idPrefix)}
          ${txt(x + 42, cy + 25, clip(shortId, 11), { size: 15, weight: 600 })}
          ${txt(x + 16, cy + 48, clip(shortSub, 16), { size: 15, fill: "var(--fav-ink-secondary)" })}
          ${txt(x + 16, cy + 70, clip(a.badge ?? a.owner, 14), { size: 15, weight: 600, fill: st.stroke })}
        </g>`;
      })
      .join("\n");
    const laneStroke =
      col.id === "needs-you"
        ? "var(--fav-amber)"
        : col.id === "ready-to-merge"
          ? "var(--fav-vermilion)"
          : "var(--fav-hairline)";
    return `<g data-column="${col.id}">
      <rect x="${x}" y="72" width="${colW}" height="340" rx="14" fill="var(--fav-surface)" stroke="${laneStroke}" stroke-width="1.5" />
      ${txt(x + colW / 2, 102, col.label, { size: 16, weight: 600, anchor: "middle", display: true })}
      <line x1="${x + 12}" y1="112" x2="${x + colW - 12}" y2="112" stroke="var(--fav-hairline)" stroke-width="1" />
      ${cards}
    </g>`;
  }).join("\n");

  const insetPr = scenario.id === "S7" ? step.prs[0] : undefined;
  const microInset = insetPr
    ? `<g data-micro-inset="true">
        <path d="M 444 412 V 420 H 856 V 428" fill="none" stroke="var(--fav-sapphire)" stroke-width="1.8" stroke-dasharray="4 3" />
        <rect x="660" y="428" width="400" height="122" rx="14" fill="var(--fav-sapphire-tint)" stroke="var(--fav-sapphire)" stroke-width="1.6" />
        ${txt(678, 456, `Micro inset · ${insetPr.id} (${insetPr.worktree})`, { size: 16, weight: 600, fill: "var(--fav-sapphire)" })}
        ${txt(678, 484, `drive-pr round ${insetPr.driveRound}/${insetPr.maxRounds} · CI: ${insetPr.ciStatus}`, { size: 15 })}
        ${txt(678, 510, `Threads: ${insetPr.threads.map((t) => `${t.id} ${t.outcome}`).join(" · ")}`, { size: 15, fill: "var(--fav-ink-secondary)" })}
        ${txt(678, 536, "Zoom to Micro scale for full checks & thread card", { size: 15, weight: 600, fill: "var(--fav-sapphire)" })}
      </g>`
    : "";

  const feedW = insetPr ? 620 : 1040;
  return `<svg class="fav-svg" viewBox="0 0 1080 568" role="img" aria-label="${esc(`${scenario.id} meso 6-column board`)}">
    <rect x="20" y="14" width="1040" height="46" rx="12" fill="var(--fav-surface)" stroke="var(--fav-hairline-strong)" stroke-width="1.4" />
    ${glyphUse("sym-server-rack", 36, 25, 24, 24, "var(--fav-sapphire)", idPrefix)}
    ${txt(70, 43, `${hostInfo?.name ?? "Host A"} · ${hostInfo?.repo ?? "repo-alpha"} · ${hostInfo?.status ?? "Line active"}`, { size: 17, weight: 600, display: true })}
    ${txt(1012, 43, `Worktrees: ${hostInfo?.activeWorktrees.length ?? 0}`, { size: 15, weight: 600, fill: "var(--fav-ink-secondary)", anchor: "end" })}
    <circle class="fav-ambient-pulse fav-ambient-only" cx="1036" cy="37" r="7" fill="var(--fav-sapphire)" />
    ${lanes}
    <g data-merge-gate="true">
      <line x1="884" y1="78" x2="884" y2="408" stroke="var(--fav-vermilion)" stroke-width="4" stroke-linecap="round" />
      ${glyphUse("sym-human-hex", 860, 214, 48, 52, "var(--fav-vermilion)", idPrefix)}
    </g>
    <g data-followup-channel="true">
      <rect x="20" y="428" width="${feedW}" height="122" rx="14" fill="var(--fav-emerald-tint)" stroke="var(--fav-emerald)" stroke-width="1.8" stroke-dasharray="6 4" />
      ${glyphUse("sym-followup", 38, 448, 28, 28, "var(--fav-emerald)", idPrefix)}
      ${txt(76, 468, "Post-merge follow-up (ADR-0013 · indirect re-entry)", { size: 17, weight: 600, fill: "var(--fav-emerald)", display: true })}
      ${txt(76, 496, "Settles arms, marks jig:followed-up, closes source issue & files related issues.", { size: 15 })}
      ${txt(76, 524, "Never opens a PR directly — new issues re-enter Coming via do-item.", { size: 15, weight: 600, fill: "var(--fav-emerald)" })}
    </g>
    ${microInset}
  </svg>`;
}

function renderHostCard(x: number, h: HostLane, idPrefix: string): string {
  const wts =
    h.activeWorktrees.length > 0 ? h.activeWorktrees.join(", ") : "idle";
  const c = h.columnCounts;
  const summary = `C:${c.coming}  P:${c["picking-up"]}  D:${c.driven}  N:${c["needs-you"]}  R:${c["ready-to-merge"]}  M:${c.merged}`;
  return `<g data-host="${esc(h.id)}">
    <rect x="${x}" y="126" width="300" height="296" rx="16" fill="var(--fav-surface)" stroke="var(--fav-sapphire)" stroke-width="1.8" />
    ${glyphUse("sym-server-rack", x + 18, 146, 30, 30, "var(--fav-sapphire)", idPrefix)}
    ${txt(x + 56, 168, `${h.name} · ${h.repo}`, { size: 18, weight: 600, display: true })}
    ${txt(x + 18, 198, clip(h.status, 28), { size: 15, weight: 600, fill: "var(--fav-sapphire)" })}
    <rect x="${x + 18}" y="218" width="264" height="80" rx="12" fill="var(--fav-surface-elevated)" stroke="var(--fav-hairline)" stroke-width="1.3" />
    ${glyphUse("sym-repo-item", x + 32, 234, 24, 24, "var(--fav-sapphire)", idPrefix)}
    ${txt(x + 64, 252, "Local worktrees", { size: 16, weight: 600 })}
    ${txt(x + 32, 282, clip(wts, 26), { size: 15, fill: "var(--fav-ink-secondary)" })}
    <rect x="${x + 18}" y="314" width="264" height="86" rx="12" fill="var(--fav-surface-elevated)" stroke="var(--fav-hairline)" stroke-width="1.3" />
    ${txt(x + 32, 342, "Local 6-column counts", { size: 15, weight: 600 })}
    ${txt(x + 32, 372, summary, { size: 15, weight: 600, fill: "var(--fav-sapphire)" })}
    ${txt(x + 32, 394, "Autonomous local tick", { size: 15, fill: "var(--fav-ink-secondary)" })}
  </g>`;
}

function fallbackHost(
  id: string,
  name: string,
  status: string,
  activeWorktrees: readonly string[],
  coming: number,
  driven: number,
): HostLane {
  return {
    id,
    name,
    repo: "repo-alpha",
    activeWorktrees,
    columnCounts: {
      coming,
      "picking-up": 0,
      driven,
      "needs-you": 0,
      "ready-to-merge": 0,
      merged: 0,
    },
    status,
    reportsToHub: true,
  };
}

export function renderMacroSvg(
  scenario: ScenarioSpec,
  step: ScenarioStep,
  idPrefix: string,
  showPlannedHub: boolean,
): string {
  const hostA =
    step.hosts[0] ??
    fallbackHost("host-a", "Host A", "Autonomous tick", ["wt-101"], 1, 1);
  const hostB =
    step.hosts[1] ??
    fallbackHost("host-b", "Host B", "Peer host standby", [], 0, 0);

  const plannedOverlay = showPlannedHub
    ? `<g data-planned-hub="true">
        <rect x="392" y="346" width="296" height="68" rx="12" fill="var(--fav-amber-tint)" stroke="var(--fav-amber)" stroke-width="1.6" stroke-dasharray="5 3" />
        ${txt(540, 374, "Planned · non-authoritative", { size: 15, weight: 600, fill: "var(--fav-amber)", anchor: "middle" })}
        ${txt(540, 398, "Advisory leases & offers", { size: 15, fill: "var(--fav-ink)", anchor: "middle" })}
      </g>`
    : "";

  return `<svg class="fav-svg" viewBox="0 0 1080 540" role="img" aria-label="${esc(`${scenario.id} macro fleet and non-authoritative Hub`)}">
    <rect x="356" y="16" width="368" height="68" rx="14" fill="var(--fav-surface)" stroke="var(--fav-hairline-strong)" stroke-width="1.5" />
    ${txt(540, 44, "Forge Webhooks (PR, CI & review events)", { size: 16, weight: 600, anchor: "middle", display: true })}
    ${txt(540, 68, "Webhooks -> Hub (event stream)", { size: 15, fill: "var(--fav-sapphire)", anchor: "middle" })}
    <path d="M 540 84 V 142 M 532 132 L 540 142 L 548 132" fill="none" stroke="var(--fav-sapphire)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />

    ${renderHostCard(20, hostA, idPrefix)}
    ${renderHostCard(760, hostB, idPrefix)}

    <path d="M 320 250 H 392 M 382 242 L 392 250 L 382 258" fill="none" stroke="var(--fav-sapphire)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
    <path d="M 760 250 H 688 M 698 242 L 688 250 L 698 258" fill="none" stroke="var(--fav-sapphire)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
    ${txt(356, 232, "report", { size: 15, weight: 600, fill: "var(--fav-sapphire)", anchor: "middle" })}
    ${txt(724, 232, "report", { size: 15, weight: 600, fill: "var(--fav-sapphire)", anchor: "middle" })}

    <rect x="392" y="148" width="296" height="184" rx="16" fill="var(--fav-sapphire-tint)" stroke="var(--fav-sapphire)" stroke-width="2" />
    ${glyphUse("sym-hub", 518, 164, 44, 44, "var(--fav-sapphire)", idPrefix)}
    <circle class="fav-ambient-pulse fav-ambient-only" cx="668" cy="174" r="8" fill="var(--fav-sapphire)" />
    ${txt(540, 236, "Jig Hub (ADR-0016)", { size: 19, weight: 600, anchor: "middle", display: true })}
    ${txt(540, 264, "Hosts -> Hub: report / read / changes", { size: 15, weight: 600, fill: "var(--fav-sapphire)", anchor: "middle" })}
    ${txt(540, 290, "Aggregates read-only fleet view", { size: 15, anchor: "middle" })}
    ${txt(540, 316, "Never commands hosts", { size: 16, weight: 600, fill: "var(--fav-vermilion)", anchor: "middle" })}
    ${plannedOverlay}

    <rect x="20" y="446" width="1040" height="74" rx="14" fill="var(--fav-emerald-tint)" stroke="var(--fav-emerald)" stroke-width="1.8" stroke-dasharray="6 4" />
    ${txt(540, 478, "Graceful local fallback: if Hub is down, Host A and Host B keep dispatching independently.", { size: 16, weight: 600, fill: "var(--fav-emerald)", anchor: "middle" })}
    ${txt(540, 504, "All active edges point inward to Hub; zero authoritative hub-to-host commands exist.", { size: 15, fill: "var(--fav-ink)", anchor: "middle" })}
  </svg>`;
}
