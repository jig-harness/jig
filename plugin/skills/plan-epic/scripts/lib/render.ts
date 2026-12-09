/**
 * Deterministic rendering of an epic's `## Execution Plan` section, and the
 * two hashes that make re-planning idempotent without comparing Markdown
 * text (A tracker rewrites Markdown on save — `-` bullets come back as `*` —
 * so a text diff would report drift on every run):
 *
 * - **render hash** — over the Markdown this module produced. Re-render only
 *   when it differs from the stamp already in the description.
 * - **structure hash** — over the open children, their sizes and every
 *   blocking edge touching one. Computable from a live snapshot alone, so a
 *   sweep can tell a stale plan (children or edges moved) from a current one.
 *
 * Both are carried in one stamp line at the end of the section, inside
 * backticks so a tracker's Markdown round-trip leaves it intact.
 */

import { byCode } from "./order.ts";
import { createHash } from "node:crypto";
import { swallow } from "../../../../shared/errors.ts";
import { currentMs, isoFromMs, parseMs } from "../../../../shared/time.ts";
import { executionPlan, renderPlanBlock } from "./execution-plan.ts";
import { bands, criticalPath, type Edge, pointsOf, restrict } from "./graph.ts";
import {
  carriesHumanLabel,
  type Child,
  type ConflictSurfaceKind,
  isOpsPending,
  isRecord,
  isTerminal,
  knownIdentifierStates,
  mergeOnlyEdge,
  type Plan,
  type PlanEdge,
  type Snapshot,
} from "./model.ts";
import { projectedOpen } from "./plan.ts";

export const STAMP_RE =
  /^\s*`plan-epic:v(1|2)(?: planned=(\d{4}-\d\d-\d\dT\d\d:\d\dZ))? structure=([0-9a-f]{12}) render=([0-9a-f]{12})`\s*$/;
export const HEADING = "## Execution Plan";

/** One issue key of any tracker (`ENG-12`, `#12`), as source text. */
export const KEY_SRC = "(?:[A-Z][A-Z0-9]*-\\d+|#[1-9]\\d*)";
const KEY_RE = new RegExp(`^${KEY_SRC}$`);

const h12 = (s: string) =>
  createHash("sha256").update(s).digest("hex").slice(0, 12);

/** Keep table delimiters and generated `<br>` separators out of authored prose. */
function tableCell(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "&#124;");
}

function readTableCell(s: string): string {
  return s
    .replace(/&#124;/g, "|")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

/** a tracker's Markdown round-trip rewrites generated table syntax on save. */
function canonicalTableLine(line: string): string {
  // One tracker writes the delimiter row with two dashes, another (Jira's
  // ADF round trip) with three and spaces.
  if (
    line === "| -- | -- | -- | -- | -- | -- |" ||
    line === "| --- | --- | --- | --- | --- | --- |"
  )
    return "|---|---|---|---|---|---|";
  if (!/^\| \d+[a-z]* \|/.test(line)) return line;
  return line.replace(/\\([[\]])/g, "$1").replace(/&#10;/g, "<br>");
}

/**
 * A step-table row as the render hash reads it. `tableCell` writes entities
 * (`&amp;`) and a tracker may save them decoded (`&`) or keep them, so both
 * forms hash alike: `&`, `<` and `>` entities are decoded until the row stops
 * changing, canonicalizing the row after each decode. The pipe entity stays
 * encoded: a decoded pipe splits the row into extra columns that
 * `readTableCell` cannot read back, so that form must read as a hand edit
 * (`plan-stale`) rather than as current. The fixed point is deliberately
 * looser than `readTableCell`, which decodes exactly once: an edit that only
 * changes escaping (`&lt;` against `<`) is not detected as a hand edit.
 * Used only for hashing.
 */
function hashLine(line: string): string {
  let row = canonicalTableLine(line);
  if (!/^\| \d+[a-z]* \|/.test(row)) return row;
  for (;;) {
    const next = canonicalTableLine(
      row.replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&"),
    );
    if (next === row) return row;
    row = next;
  }
}

function hashBody(lines: string[]): string {
  return lines.map(hashLine).join("\n");
}

function stepSuffix(index: number): string {
  let n = index + 1;
  let suffix = "";
  while (n > 0) {
    n -= 1;
    suffix = String.fromCharCode(97 + (n % 26)) + suffix;
    n = Math.floor(n / 26);
  }
  return suffix;
}

/** Stop at the next heading at the same or a higher level, preserving nested headings in this section. */
function sectionBounds(lines: string[], start: number): number {
  const level =
    /^(#{1,3})\s/.exec((lines[start] as string).trim())?.[1]?.length ?? 2;
  for (let i = start + 1; i < lines.length; i++) {
    const next = /^(#{1,6})\s/.exec((lines[i] as string).trim());
    if (next && (next[1] as string).length <= level) return i;
  }
  return lines.length;
}

/** The `## Execution Plan` section of a description: its lines, its heading's index and the index its section ends at. */
function locateSection(
  description: string,
): { lines: string[]; start: number; boundary: number } | null {
  const lines = description.split("\n");
  const start = lines.findIndex((l) =>
    /^#{1,3}\s*Execution Plan\s*$/.test(l.trim()),
  );
  if (start < 0) return null;
  return { lines, start, boundary: sectionBounds(lines, start) };
}

/** An issue key as the step table shows it: a link where the tracker gave one. */
function issueLink(id: string, c: Child): string {
  return c.url === null || /[()\s]/.test(c.url) ? id : `[${id}](${c.url})`;
}

/** Whether a child waits on a person by its labels. */
function humanByLabel(snap: Snapshot, c: Child): boolean {
  return carriesHumanLabel(c.labels, snap.settings.hitlLabel);
}

export function structureHash(
  open: Array<{ id: string; size: string | null; human: boolean }>,
  edges: Edge[],
): string {
  const openIds = new Set(open.map((o) => o.id));
  const touching = edges
    .filter((e) => openIds.has(e.from) || openIds.has(e.to))
    .map((e) => `${e.from}>${e.to}`);
  return h12(
    JSON.stringify({
      open: open
        .map((o) => `${o.id}:${o.size ?? "-"}:${o.human ? "human" : "agent"}`)
        .sort(byCode),
      edges: [...new Set(touching)].sort(byCode),
    }),
  );
}

/** Every live `blocks` edge touching a child, de-duplicated (a child↔child edge is seen from both ends). */
export function liveBlockEdges(snap: Snapshot): Edge[] {
  const seen = new Set<string>();
  const out: Edge[] = [];
  const add = (from: string, to: string) => {
    const k = `${from}>${to}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push({ from, to });
    }
  };
  for (const c of snap.children) {
    for (const r of c.relations)
      if (r.type === "blocks") add(c.identifier, r.other.identifier);
    for (const r of c.inverseRelations)
      if (r.type === "blocks") add(r.other.identifier, c.identifier);
  }
  return out;
}

/** Structure of the epic as the tracker has it now — what a sweep compares against the stamp. */
export function liveStructureHash(snap: Snapshot): string {
  const open = snap.children.filter((c) => !isTerminal(c.state));
  return structureHash(
    open.map((c) => ({
      id: c.identifier,
      size: c.size,
      human: humanByLabel(snap, c),
    })),
    liveBlockEdges(snap),
  );
}

/** Structure the epic will have once the plan is applied: the blockers it wires are its dependency edges only, since a conflict edge has no native relation. */
export function plannedStructureHash(snap: Snapshot, plan: Plan): string {
  const open = new Set(projectedOpen(snap, plan));
  const kids = snap.children.filter((c) => open.has(c.identifier));
  return structureHash(
    kids.map((c) => ({
      id: c.identifier,
      size: c.size,
      human: humanByLabel(snap, c),
    })),
    plan.edges.filter((e) => e.kind === "dependency"),
  );
}

/**
 * The stamp INSIDE the `## Execution Plan` section, never one that merely
 * appears somewhere in the description. A global search over the whole text
 * would trust a stamp copied into an unrelated section, or one left behind
 * after the heading itself was deleted — either way treating a plan as
 * current (or even present) that the tracker no longer shows.
 */
export function readStamp(description: string): {
  version: 1 | 2;
  planned: string | null;
  structure: string;
  render: string;
} | null {
  const found = locateSection(description);
  if (found === null) return null;
  const m = found.lines
    .slice(found.start, found.boundary)
    .map((line) => STAMP_RE.exec(line))
    .find(Boolean);
  if (
    !m ||
    (m[1] === "2" && (!m[2] || !Number.isFinite(parseMs(m[2] as string))))
  )
    return null;
  return {
    version: m[1] === "2" ? 2 : 1,
    planned: m[2] ?? null,
    structure: m[3] as string,
    render: m[4] as string,
  };
}

/**
 * Hash of the LIVE Execution Plan body — the text actually sitting between
 * the heading and the stamp line right now, computed the same way {@link
 * renderPlan} hashes its own freshly-rendered body. Compared against the
 * stamp's own recorded `render` value so a human edit to the body that left
 * the stamp line untouched reads as untrustworthy rather than current: the
 * stamp is a claim about content, and nothing before this verified the claim
 * against the content actually there. `null` when there is no heading, or no
 * stamp line within the section, to compare against.
 */
export function liveRenderHash(description: string): string | null {
  const found = locateSection(description);
  if (found === null) return null;
  const section = found.lines.slice(found.start, found.boundary);
  const stampIdx = section.findIndex((l) => STAMP_RE.test(l));
  if (stampIdx < 0) return null;
  const stamp = STAMP_RE.exec(section[stampIdx] as string);
  if (
    stamp?.[1] === "2" &&
    (!stamp[2] ||
      !section.includes(`Planned ${stamp[2].slice(0, 10)} by /plan-epic`))
  )
    return null;
  // The stamp closes this skill's section. Text after it is a hand edit too,
  // and must not be invisible to the render hash.
  if (section.slice(stampIdx + 1).some((line) => line.trim() !== ""))
    return null;
  const body = hashBody(section.slice(0, stampIdx))
    .replace(/\s+$/, "")
    // a tracker rewrites a saved `- ` bullet to `* ` on its own (this module's
    // own header comment) — renderPlan only ever emits `- `, never `*`, so
    // canonicalizing back before hashing means that harmless round-trip
    // rewrite never reads as a hand edit the way any OTHER text change
    // would. Matching renderPlan's own choice of marker, not a general
    // Markdown normalizer.
    .replace(/^\* /gm, "- ");
  return h12(body.replace(/^Planned \d{4}-\d\d-\d\d by \/plan-epic\n\n/m, ""));
}

const byIdentifier = (a: { from: string; to: string }, b: typeof a) =>
  a.from.localeCompare(b.from) || a.to.localeCompare(b.to);

/** What the section's parts read from the snapshot and the plan, computed once. */
interface RenderView {
  snap: Snapshot;
  plan: Plan;
  byId: Map<string, Child>;
  open: string[];
  openSet: Set<string>;
  inner: Edge[];
}

function mermaidText(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/#/g, "#35;")
    .replace(/"/g, "#quot;")
    .replace(/[<>]/g, "");
}

function shortTitle(title: string): string {
  const plain = title
    .replace(/[`*_[\]{}()<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= 44) return plain;
  const prefix = plain.slice(0, 44);
  const lastSpace = prefix.lastIndexOf(" ");
  return `${(lastSpace > 20 ? prefix.slice(0, lastSpace) : prefix).trimEnd()}…`;
}

const mermaidNodeId = (id: string) => `n_${id.replace(/[^A-Za-z0-9]/g, "_")}`;

function mermaidNode(view: RenderView, id: string): string {
  const { snap, plan, byId } = view;
  const c = byId.get(id);
  const label = c
    ? `${id} ${shortTitle(c.title)} · ${c.size ?? "unsized"}`
    : `${id} · outside`;
  const human =
    c &&
    (plan.gates?.find((g) => g.issue === id)?.gate ??
      (humanByLabel(snap, c) ? "human" : "agent")) === "human";
  return human
    ? `${mermaidNodeId(id)}{{"${mermaidText(label)}"}}`
    : `${mermaidNodeId(id)}["${mermaidText(label)}"]`;
}

/** The open children that start now: every plan predecessor is finished (or, for a merge-only edge, waiting on its operator). */
function startNow(view: RenderView): string[] {
  const { snap, plan, open } = view;
  const knownStates = knownIdentifierStates(snap);
  return open.filter((id) =>
    plan.edges
      .filter((e) => e.to === id)
      .every((e) => {
        const state = knownStates.get(e.from);
        return (
          state !== undefined &&
          (isTerminal(state) ||
            (mergeOnlyEdge(e, snap) && isOpsPending(snap, state)))
        );
      }),
  );
}

function renderMermaid(
  view: RenderView,
  pathEdges: ReadonlySet<string>,
): string[] {
  const { plan, byId, openSet } = view;
  const lines = ["### Execution graph", "", "```mermaid", "flowchart LR"];
  for (const [i, lane] of plan.lanes.entries()) {
    const items = lane.issues.filter((id) => openSet.has(id)).sort(byCode);
    if (items.length === 0) continue;
    lines.push(`  subgraph lane_${i}["${mermaidText(lane.name)}"]`);
    for (const id of items) lines.push(`    ${mermaidNode(view, id)}`);
    lines.push("  end");
  }
  const graphEdges = plan.edges.filter(
    (e) =>
      (openSet.has(e.to) && (openSet.has(e.from) || !byId.has(e.from))) ||
      (openSet.has(e.from) && !byId.has(e.to)),
  );
  const outside = [
    ...new Set(
      graphEdges.flatMap((e) => [e.from, e.to]).filter((id) => !byId.has(id)),
    ),
  ].sort(byCode);
  if (outside.length) {
    lines.push('  subgraph outside["Outside the epic"]');
    for (const id of outside) lines.push(`    ${mermaidNode(view, id)}`);
    lines.push("  end", "  style outside stroke-dasharray: 5 5");
  }
  for (const e of graphEdges.slice().sort(byIdentifier))
    lines.push(
      `  ${mermaidNodeId(e.from)} ${pathEdges.has(`${e.from}>${e.to}`) ? "==>" : "-->"} ${mermaidNodeId(e.to)}`,
    );
  lines.push("```", "");
  return lines;
}

function stepRow(
  view: RenderView,
  laneOf: ReadonlyMap<string, string>,
  position: { level: number; index: number; width: number },
  id: string,
): string {
  const { snap, plan, byId } = view;
  const c = byId.get(id) as Child;
  const incoming = plan.edges
    .filter((e) => e.to === id)
    .sort((a, b) => a.from.localeCompare(b.from));
  const gate =
    plan.gates?.find((g) => g.issue === id)?.gate ??
    (humanByLabel(snap, c) ? "human" : "agent");
  const step = `${position.level + 1}${position.width > 1 ? stepSuffix(position.index) : ""}`;
  const blockedBy =
    incoming
      .map(
        (e) =>
          `${e.from} (${e.kind}${mergeOnlyEdge(e, snap) ? ", after merge" : ""})`,
      )
      .join("<br>") || "—";
  const why =
    incoming
      .map((e) =>
        tableCell(
          `${e.from}: ${e.reason}${mergeOnlyEdge(e, snap) ? `; overlapping files: ${(e.conflictFiles ?? []).join(", ")}` : ""}`,
        ),
      )
      .join("<br>") || "—";
  return `| ${step} | ${issueLink(id, c)} ${tableCell(c.title)}${gate === "human" ? " ⬡ human gate" : ""} | ${c.size ?? "unsized"} | ${tableCell(laneOf.get(id) ?? "")} | ${blockedBy} | ${why} |`;
}

function renderSteps(view: RenderView): string[] {
  const { plan, open, openSet, inner } = view;
  const laneOf = new Map<string, string>();
  for (const l of plan.lanes) for (const x of l.issues) laneOf.set(x, l.name);
  const lines = [
    "### Steps",
    "",
    "Parallel steps share a number; each issue starts when its own blockers are complete.",
    "",
    "| Step | Issue | Size | Lane | Blocked by (kind) | Why this order |",
    "|---|---|---|---|---|---|",
  ];
  for (const [level, band] of bands(open, inner).entries())
    for (const [index, id] of band.entries())
      lines.push(
        stepRow(view, laneOf, { level, index, width: band.length }, id),
      );
  lines.push("");
  // Only edge decisions the table cannot fully express need metadata.
  const metadataEdges = plan.edges.filter(
    (e) =>
      e.conflictSurfaceKinds || e.manualOpsPredecessor || !openSet.has(e.to),
  );
  for (const e of metadataEdges.slice().sort(byIdentifier))
    lines.push(
      `\`plan-epic-edge:${Buffer.from(JSON.stringify(e)).toString("base64url")}\``,
    );
  if (metadataEdges.length) lines.push("");
  return lines;
}

/** The open children's part of the section: start-now, critical path, graph and step table. */
function renderOpenChildren(view: RenderView): string[] {
  const { snap, plan, byId, open, inner } = view;
  const weight = (n: string) => pointsOf(byId.get(n)?.size ?? null);
  const cp = criticalPath(open, inner, weight);
  const pathEdges = new Set(
    cp.path.slice(1).map((n, i) => `${cp.path[i]}>${n}`),
  );
  const ready = startNow(view);
  const lines = [
    `**Start now:** ${ready.length ? ready.join(", ") : "none — every open child has an unfinished or unverified predecessor"}`,
    "",
    `**Critical path (${cp.weight} pts):** ${cp.path.join(" → ")}${plan.criticalPathRationale ? ` — ${plan.criticalPathRationale}` : ""}`,
    "",
  ];
  // The graph is drawn only where the tracker renders Mermaid; the step
  // table below always carries the links.
  if (snap.settings.mermaid) lines.push(...renderMermaid(view, pathEdges));
  lines.push(...renderSteps(view));
  return lines;
}

/** The sections after the steps: gate and priority overrides, batches and notes. */
function renderAnnotations(view: RenderView): string[] {
  const { snap, plan, openSet } = view;
  const lines: string[] = [];
  if (plan.gates?.length) {
    lines.push("### Gate overrides", "");
    for (const g of plan.gates
      .slice()
      .sort((a, b) => a.issue.localeCompare(b.issue)))
      lines.push(`- ${g.issue} — ${g.gate}: ${g.reason}`);
    lines.push("");
  }
  const overrides = plan.priorityOverrides.filter((o) => openSet.has(o.issue));
  if (overrides.length > 0) {
    lines.push(
      "### Priority overrides",
      "",
      "These are the requested priorities before blocker propagation. Change an override in the next plan; a direct priority edit in the tracker does not rewrite this approved decision.",
      "",
    );
    for (const o of overrides
      .slice()
      .sort((a, b) => a.issue.localeCompare(b.issue)))
      lines.push(`- ${o.issue} — priority ${o.priority}: ${o.reason}`);
    lines.push("");
  }
  if (plan.batches.length > 0) {
    lines.push("### Batch opportunities", "");
    for (const b of plan.batches)
      lines.push(`- ${b.issues.join(" + ")} — ${b.reason}`);
    lines.push(
      "",
      `These are advisory candidates. Re-run \`/jig:work-batch ${snap.epic.identifier}\` and select from its fresh proposal; it may choose different issues.`,
      "",
    );
  }
  if (plan.notes.length > 0) {
    lines.push("### Notes", "");
    for (const n of plan.notes) lines.push(`- ${n}`);
    lines.push("");
  }
  return lines;
}

function renderClosed(snap: Snapshot, plan: Plan): string[] {
  const closing = new Set(plan.closures.map((c) => c.issue));
  const closed = snap.children.filter(
    (c) => isTerminal(c.state) || closing.has(c.identifier),
  );
  if (closed.length === 0) return [];
  return [
    `**Closed:** ${closed
      .map((c) => {
        const target = plan.closures.find((x) => x.issue === c.identifier);
        // Render the state the closure lands in, so the post-apply render is byte-identical.
        const name =
          target && !isTerminal(c.state)
            ? snap.settings.closeStates[target.as]
            : c.state.name;
        return `${c.identifier} (${name})`;
      })
      .join(", ")}`,
    "",
  ];
}

/**
 * Ordinary derived priorities stay in the tracker. A reasoned override is a
 * decision, so its requested value and reason are both rendered. The live
 * blocker priority may have been raised by propagation and cannot recover
 * that request, even when it equals a successor's priority.
 */
export function renderPlan(
  snap: Snapshot,
  plan: Plan,
  plannedAtMs: number = currentMs(),
): string {
  const plannedAt = isoFromMs(plannedAtMs);
  const open = projectedOpen(snap, plan);
  const view: RenderView = {
    snap,
    plan,
    byId: new Map(snap.children.map((c) => [c.identifier, c])),
    open,
    openSet: new Set(open),
    inner: restrict(open, plan.edges),
  };
  const lines: string[] = [
    HEADING,
    "",
    `> Rendered by \`/jig:plan-epic\` from its plan and the tracker's own relations — re-run \`/jig:plan-epic ${snap.epic.identifier}\` to change it; edits inside this section are overwritten.`,
    "",
    `Planned ${plannedAt.slice(0, 10)} by /plan-epic`,
    "",
    `**Intent:** ${plan.intent}`,
    "",
    ...(open.length === 0
      ? ["No open sub-issues remain.", ""]
      : renderOpenChildren(view)),
    ...renderAnnotations(view),
    ...renderClosed(snap, plan),
    renderPlanBlock(
      executionPlan(snap, plan),
      snap.settings.executionPlanBlock,
    ),
    "",
  ];
  const body = lines.join("\n");
  // Trimmed before hashing so this matches liveRenderHash's own normalization
  // of the text it extracts back out of a live description — the two must
  // hash identically over identical content for `computeChangeset` to tell a
  // trustworthy stamp from a hand-edited one.
  const renderHash = h12(
    hashBody(body.split("\n"))
      .replace(/\s+$/, "")
      .replace(/^Planned \d{4}-\d\d-\d\d by \/plan-epic\n\n/m, ""),
  );
  // A blank line first: glued to the last bullet it would parse as that item's continuation.
  return `${body}\n\`plan-epic:v2 planned=${plannedAt.slice(0, 16)}Z structure=${plannedStructureHash(snap, plan)} render=${renderHash}\``;
}

/**
 * Splice `section` into `description`. Returns the new description and what
 * was replaced: `stamped` (this skill's own previous render), `legacy` (a
 * hand-written or older filing-time plan — the caller must treat replacing it as
 * a judgment call), or `absent` (appended).
 */
export function spliceSection(
  description: string,
  section: string,
): {
  description: string;
  replaced: "stamped" | "legacy" | "absent";
  removed: string;
} {
  const found = locateSection(description);
  if (found === null) {
    const base = description.replace(/\s+$/, "");
    return {
      description: base ? `${base}\n\n${section}\n` : `${section}\n`,
      replaced: "absent",
      removed: "",
    };
  }
  const { lines, start, boundary } = found;
  // The section's own boundary, computed once and shared by both searches
  // below — a stamp line search that ran unbounded past it would find a
  // stamp belonging to an entirely different, later section (e.g. a `##
  // Later` heading whose own text happens to carry a stamp-shaped string,
  // or a stray copy left over from a past edit) and delete everything in
  // between as if it were part of THIS section (readStamp already bounds
  // its own search the same way, for the identical reason).
  const stamped = lines.some(
    (l, i) => i > start && i < boundary && STAMP_RE.test(l),
  );
  const end = stamped ? boundary : legacySectionEnd(lines, start, boundary);
  // An older filing-time plan is introduced by a `---` rule; it belongs to the section.
  let from = start;
  while (from > 0 && (lines[from - 1] as string).trim() === "") from--;
  if (from > 0 && /^(-{3,}|\*{3,})$/.test((lines[from - 1] as string).trim()))
    from--;
  const removed = lines.slice(from, end).join("\n");
  const before = lines.slice(0, from).join("\n").replace(/\s+$/, "");
  const after = lines.slice(end).join("\n").replace(/^\s+/, "");
  const parts = [before, section, after].filter((p) => p.length > 0);
  return {
    description: `${parts.join("\n\n")}\n`,
    replaced: stamped ? "stamped" : "legacy",
    removed,
  };
}

/** Where an unstamped section ends: after its `Wire these blockers` line when it has one, else at its boundary. */
function legacySectionEnd(
  lines: string[],
  start: number,
  boundary: number,
): number {
  for (let i = start + 1; i < boundary; i++)
    if (/Wire these blockers/.test(lines[i] as string)) return i + 1;
  return boundary;
}

/** The issue key a step table's issue cell starts with, linked or plain. */
function tableIssueKey(cell: string): string | undefined {
  const m = new RegExp(
    `^(?:\\[(${KEY_SRC})\\]\\([^)\\s]*\\)|(${KEY_SRC}))\\s`,
  ).exec(cell);
  return m?.[1] ?? m?.[2];
}

export interface RecoveredPlan {
  intent: string | null;
  criticalPath: string[] | null;
  criticalPathWeight: number | null;
  criticalPathRationale: string | null;
  edgeReasons: Map<string, Omit<PlanEdge, "from" | "to">>;
  lanes: Array<{ name: string; issues: string[] }>;
  batches: Array<{ issues: string[]; reason: string }>;
  notes: string[];
  priorityOverrides: Array<{ issue: string; priority: number; reason: string }>;
  gates: Array<{ issue: string; gate: "human"; reason: string }>;
}

/** What the step table says about one edge: its kind, its reason and whether it is merge-only. */
interface TableEdge {
  kind: "dependency" | "conflict";
  reason: string;
  afterMerge: boolean;
}

/** The state of one recovery: what is recovered so far and where the reader is in the section. */
interface Recovery {
  out: RecoveredPlan;
  version: 1 | 2;
  /** The `###` heading the reader is under. */
  section: string;
  tableEdges: Map<string, TableEdge>;
  tableIssues: Set<string>;
}

const RECOVER_ID = `(${KEY_SRC})`;
const OUTSIDE = "(?: \\(outside the epic[^)]*\\))?";
const EDGE_BULLET = new RegExp(
  `^${RECOVER_ID}${OUTSIDE} (?:blocks|precedes) ${RECOVER_ID}${OUTSIDE} — (dependency|conflict): (.+)$`,
);
const OVERRIDE_BULLET = new RegExp(`^${RECOVER_ID} — priority ([1-4]): (.+)$`);
const GATE_BULLET = new RegExp(`^${RECOVER_ID} — (human): (.+)$`);
const BATCH_BULLET = new RegExp(`^(${KEY_SRC}(?: \\+ ${KEY_SRC})+) — (.+)$`);
const PREDECESSOR_CELL = new RegExp(
  `^(${KEY_SRC}) \\((dependency|conflict)(, after merge)?\\)$`,
);

/** The edge a `plan-epic-edge:` line carries, or `null` when it is unreadable or lacks what an edge needs. */
function parseEdgeMetadata(encoded: string): PlanEdge | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch (err) {
    swallow(err, "an edge metadata line that is not JSON reads as no plan");
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { from, to, kind, reason } = parsed;
  if (
    typeof from !== "string" ||
    typeof to !== "string" ||
    !KEY_RE.test(from) ||
    !KEY_RE.test(to) ||
    (kind !== "conflict" && kind !== "dependency") ||
    typeof reason !== "string" ||
    reason.trim() === ""
  )
    return null;
  return {
    from,
    to,
    kind,
    reason,
    ...(parsed.conflictSurfaceKinds
      ? {
          conflictSurfaceKinds:
            parsed.conflictSurfaceKinds as ConflictSurfaceKind[],
        }
      : {}),
    ...(parsed.conflictFiles
      ? { conflictFiles: parsed.conflictFiles as string[] }
      : {}),
    ...(parsed.manualOpsPredecessor
      ? { manualOpsPredecessor: true as const }
      : {}),
  };
}

/** A `plan-epic-edge:` line: false when the section cannot be trusted. */
function readEdgeMetadata(r: Recovery, line: string): boolean {
  const encoded = /^`plan-epic-edge:([A-Za-z0-9_-]+)`$/.exec(line);
  if (!encoded) return false;
  const e = parseEdgeMetadata(encoded[1] as string);
  if (e === null) return false;
  const key = `${e.from}>${e.to}`;
  if (r.version === 2 && r.out.edgeReasons.has(key)) return false;
  r.out.edgeReasons.set(key, {
    kind: e.kind,
    reason: e.reason,
    ...(e.conflictSurfaceKinds
      ? { conflictSurfaceKinds: e.conflictSurfaceKinds }
      : {}),
    ...(e.conflictFiles ? { conflictFiles: e.conflictFiles } : {}),
    ...(e.manualOpsPredecessor ? { manualOpsPredecessor: true } : {}),
  });
  return true;
}

/** A heading, the intent line or the critical-path line: true when the line was one of them. */
function readProse(r: Recovery, line: string): boolean {
  const heading = /^###\s+(.+)$/.exec(line);
  if (heading) {
    r.section = (heading[1] as string).trim();
    return true;
  }
  const intent = /^\*\*Intent:\*\*\s+(.+)$/.exec(line);
  if (intent) {
    r.out.intent = (intent[1] as string).trim();
    return true;
  }
  const rationale = /^\*\*Critical path \((\d+) pts\):\*\* (.+?) — (.+)$/.exec(
    line,
  );
  if (!rationale) return false;
  const path = (rationale[2] as string).split(" → ");
  if (path.every((id) => KEY_RE.test(id))) {
    r.out.criticalPath = path;
    r.out.criticalPathWeight = Number(rationale[1]);
    r.out.criticalPathRationale = rationale[3] as string;
  }
  return true;
}

/** One predecessor of a step row: false when its blocker cell and reason cell disagree. */
function readPredecessor(
  r: Recovery,
  issue: string,
  item: string,
  reasonCell: string | undefined,
): boolean {
  const predecessor = PREDECESSOR_CELL.exec(item.trim());
  if (!predecessor) return item.trim() === "—" && reasonCell?.trim() === "—";
  const reason = readTableCell(reasonCell as string);
  const prefix = `${predecessor[1]}: `;
  if (!reason.startsWith(prefix) || reason.length === prefix.length)
    return false;
  const key = `${predecessor[1]}>${issue}`;
  if (r.tableEdges.has(key)) return false;
  r.tableEdges.set(key, {
    kind: predecessor[2] as "dependency" | "conflict",
    reason: reason.slice(prefix.length),
    afterMerge: !!predecessor[3],
  });
  return true;
}

/** A row of the step table: false when the section cannot be trusted. */
function readStepRow(r: Recovery, line: string): boolean {
  const cells = line.split(/(?<!\\)\|/).map((x) => x.trim());
  const issue = tableIssueKey(cells[2] ?? "");
  const lane = readTableCell(cells[4] ?? "");
  if (!issue || !lane) return true;
  r.tableIssues.add(issue);
  const blockers = (cells[5] ?? "").split("<br>");
  const reasons = (cells[6] ?? "").split("<br>");
  if (blockers.length !== reasons.length) return false;
  for (const [i, item] of blockers.entries())
    if (!readPredecessor(r, issue, item, reasons[i])) return false;
  const found = r.out.lanes.find((x) => x.name === lane);
  if (found) found.issues.push(issue);
  else r.out.lanes.push({ name: lane, issues: [issue] });
  return true;
}

/** One reader per `###` section whose bullets carry recoverable judgment. */
const BULLET_READERS: Record<
  string,
  (out: RecoveredPlan, item: string) => void
> = {
  Blockers(out, item) {
    const m = EDGE_BULLET.exec(item);
    if (m)
      out.edgeReasons.set(`${m[1]}>${m[2]}`, {
        kind: m[3] as "dependency" | "conflict",
        reason: m[4] as string,
      });
  },
  "Priority overrides"(out, item) {
    const m = OVERRIDE_BULLET.exec(item);
    if (m)
      out.priorityOverrides.push({
        issue: m[1] as string,
        priority: Number(m[2]),
        reason: m[3] as string,
      });
  },
  "Gate overrides"(out, item) {
    const m = GATE_BULLET.exec(item);
    if (m)
      out.gates.push({
        issue: m[1] as string,
        gate: "human",
        reason: m[3] as string,
      });
  },
  Lanes(out, item) {
    const m = /^\*\*(.+?):\*\*\s*(.*)$/.exec(item);
    if (m)
      out.lanes.push({
        name: m[1] as string,
        issues: (m[2] as string)
          .split("→")
          .map((s) => s.trim())
          .filter(Boolean),
      });
  },
  "Batch opportunities"(out, item) {
    const m = BATCH_BULLET.exec(item);
    if (m)
      out.batches.push({
        issues: (m[1] as string).split(" + "),
        reason: m[2] as string,
      });
  },
  Notes(out, item) {
    out.notes.push(item);
  },
};

function readBullet(r: Recovery, line: string): void {
  const bullet = /^[*-]\s+(.+)$/.exec(line);
  if (!bullet) return;
  if (Object.hasOwn(BULLET_READERS, r.section))
    BULLET_READERS[r.section]?.(r.out, bullet[1] as string);
}

/** One line of the section: false when the section cannot be trusted. */
function readLine(r: Recovery, raw: string): boolean {
  const line = canonicalTableLine(raw.trim());
  if (line.startsWith("`plan-epic-edge:")) return readEdgeMetadata(r, line);
  if (readProse(r, line)) return true;
  if (r.section === "Steps" && /^\| \d+[a-z]* \|/.test(line))
    return readStepRow(r, line);
  readBullet(r, line);
  return true;
}

/** One table edge against the metadata line that carries its conflict details, adding it when the table is all there is. */
function tableEdgeAgrees(r: Recovery, key: string, table: TableEdge): boolean {
  const metadata = r.out.edgeReasons.get(key);
  if (!metadata) {
    if (table.afterMerge) return false;
    r.out.edgeReasons.set(key, { kind: table.kind, reason: table.reason });
    return true;
  }
  const files = metadata.conflictFiles?.join(", ");
  const shown = table.afterMerge
    ? `${metadata.reason}; overlapping files: ${files ?? ""}`
    : metadata.reason;
  return (
    metadata.kind === table.kind &&
    table.reason === shown &&
    !(table.afterMerge && !files)
  );
}

/** The v2 section's table and its edge metadata must tell the same story. */
function tableAgreesWithMetadata(r: Recovery): boolean {
  for (const [key, table] of r.tableEdges)
    if (!tableEdgeAgrees(r, key, table)) return false;
  return [...r.out.edgeReasons.keys()].every(
    (key) =>
      !r.tableIssues.has(key.split(">")[1] as string) || r.tableEdges.has(key),
  );
}

/**
 * Best-effort inverse of {@link renderPlan} over a STAMPED section, so a
 * re-plan starts from the judgment already recorded (intent, lanes, edge
 * reasons, batches, notes) rather than from placeholders. Tolerates a tracker's
 * Markdown rewriting (`*` bullets). Anything it cannot read is simply absent
 * from the result — `init-plan` then leaves a placeholder that `propose`
 * refuses, so a parse miss can never pass as a decision.
 */
export function recoverPlan(description: string): RecoveredPlan | null {
  const stamp = readStamp(description);
  if (!stamp || liveRenderHash(description) !== stamp.render) return null;
  const found = locateSection(description);
  if (found === null) return null;
  const { lines, start, boundary } = found;
  // Bounded the same way readStamp/spliceSection/liveRenderHash already are —
  // an unbounded search here would happily recover a stamp (and everything
  // parsed "as though stamped") belonging to a LATER section, e.g. a `##
  // Later` heading whose own text happens to contain a stamp-shaped string.
  const end = lines.findIndex(
    (l, i) => i > start && i < boundary && STAMP_RE.test(l),
  );
  if (end < 0) return null;
  const recovery: Recovery = {
    out: {
      intent: null,
      criticalPath: null,
      criticalPathWeight: null,
      criticalPathRationale: null,
      edgeReasons: new Map(),
      lanes: [],
      batches: [],
      notes: [],
      priorityOverrides: [],
      gates: [],
    },
    version: stamp.version,
    section: "",
    tableEdges: new Map(),
    tableIssues: new Set(),
  };
  for (const raw of lines.slice(start + 1, end))
    if (!readLine(recovery, raw)) return null;
  if (stamp.version === 2 && !tableAgreesWithMetadata(recovery)) return null;
  return recovery.out;
}
