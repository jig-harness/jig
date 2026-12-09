/**
 * `/jig:plan-epic sweep`: read-only ranking of every open epic's plan health,
 * computed from a live {@link Snapshot} plus {@link lint}: no plan block, a
 * stale stamp, or lint findings by severity. This module never writes to the
 * tracker; it only ranks.
 */

import { lint } from "./lint.ts";
import type { Finding, Snapshot } from "./model.ts";

export type PlanStatus = "missing" | "stale" | "current";

export interface EpicHealth {
  identifier: string;
  title: string;
  url: string | null;
  priority: number;
  planStatus: PlanStatus;
  findingCounts: { error: number; warn: number; info: number };
  findings: Finding[];
}

/**
 * Derived from lint's own finding codes — the single place that decides "no
 * plan" vs "stale" vs "current", rather than re-deriving a second opinion
 * from {@link readStamp} here. `plan-missing` (no `## Execution Plan` at
 * all) and `plan-unstamped` (the heading exists but was never rendered by
 * this skill) both mean there is no trustworthy plan to read; `plan-stale`
 * (structure moved, or the body was hand-edited) and `plan-aged` (aged past
 * `maxPlanAgeDays` with nothing else stale) both mean a plan exists but
 * needs a fresh look.
 */
export function planStatusFromFindings(findings: Finding[]): PlanStatus {
  if (
    findings.some(
      (f) => f.code === "plan-missing" || f.code === "plan-unstamped",
    )
  )
    return "missing";
  if (findings.some((f) => f.code === "plan-stale" || f.code === "plan-aged"))
    return "stale";
  return "current";
}

export function computeEpicHealth(
  snap: Snapshot,
  options: { nowMs?: number; maxAgeDays?: number } = {},
): EpicHealth {
  const findings = lint(snap, options);
  const findingCounts = { error: 0, warn: 0, info: 0 };
  for (const f of findings) findingCounts[f.severity]++;
  return {
    identifier: snap.epic.identifier,
    title: snap.epic.title,
    url: snap.epic.url,
    priority: snap.epic.priority,
    planStatus: planStatusFromFindings(findings),
    findingCounts,
    findings,
  };
}

const STATUS_RANK: Record<PlanStatus, number> = {
  missing: 0,
  stale: 1,
  current: 2,
};

/**
 * Worst plan health first: no plan, then stale, then current; within a tier,
 * more errors before more warns before more infos; identifier breaks any
 * remaining tie so the order is stable across runs (never insertion order,
 * which depends on the tracker's own paging).
 */
export function rankEpics(epics: EpicHealth[]): EpicHealth[] {
  return [...epics].sort(
    (a, b) =>
      STATUS_RANK[a.planStatus] - STATUS_RANK[b.planStatus] ||
      b.findingCounts.error - a.findingCounts.error ||
      b.findingCounts.warn - a.findingCounts.warn ||
      b.findingCounts.info - a.findingCounts.info ||
      a.identifier.localeCompare(b.identifier),
  );
}

const STATUS_LABEL: Record<PlanStatus, string> = {
  missing: "NONE",
  stale: "STALE",
  current: "OK",
};

/** Plain-text dry-run table. Nothing here mutates the tracker. */
export function formatSweepTable(ranked: EpicHealth[]): string {
  if (ranked.length === 0) return "No open epics found.";
  const header = ["STATUS", "ERR", "WARN", "INFO", "PRI", "EPIC", "TITLE"];
  const rows = ranked.map((e) => [
    STATUS_LABEL[e.planStatus],
    String(e.findingCounts.error),
    String(e.findingCounts.warn),
    String(e.findingCounts.info),
    String(e.priority),
    e.identifier,
    e.title,
  ]);
  const widths = header.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] as string).length)),
  );
  const line = (cells: string[]) =>
    cells
      .map((c, i) =>
        i === cells.length - 1 ? c : c.padEnd(widths[i] as number),
      )
      .join("  ");
  return [line(header), ...rows.map(line)].join("\n");
}
