/**
 * What the Running view's load says of its two sources: the last tick's
 * record, read under the act lock, and the local loop's view of the host,
 * read every few seconds; each with its load factor and its age, and the
 * local view's runs whose processes are gone. Pure, so it is checked
 * without a browser.
 */
import type {
  LineSnapshot,
  LoadGauge,
  LocalView,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { ago, plural } from "./format.ts";
import { GAUGE_NAMES } from "./load-view.ts";

export interface SourceRow {
  /** "Last tick" or "Local view". */
  source: string;
  /** "82% · memory binds", or why no figure. */
  figure: string;
  /** "12 s ago", "4 min ago". */
  age: string;
}

export interface LocalSources {
  rows: SourceRow[];
  /** "3 runs: 2 alive, 1 gone", or that none is recorded. */
  runs: string;
  /** Each run whose processes are gone, with why. */
  gone: Array<{ key: string; text: string }>;
}

/** How long ago a time was: seconds under a minute, else the page's minutes. */
export function ageOf(thenMs: number, nowMs: number): string {
  const seconds = Math.max(0, Math.floor((nowMs - thenMs) / 1000));
  return seconds < 60 ? `${seconds} s ago` : `${ago(thenMs, nowMs)} ago`;
}

const percent = (fill: number) => `${Math.round(fill * 100)}%`;

function figureOf(
  factor: number | null,
  binds: LoadGauge | null,
  unread?: string,
): string {
  if (unread !== undefined) return `gauges not read: ${unread}`;
  return factor === null || binds === null
    ? "no gauge read"
    : `${percent(factor)} · ${GAUGE_NAMES[binds].toLowerCase()} binds`;
}

function runsText(view: LocalView): string {
  if (view.runs.length === 0) return "No recorded run";
  const counts = new Map<string, number>();
  for (const run of view.runs)
    counts.set(run.processes, (counts.get(run.processes) ?? 0) + 1);
  const parts = ["alive", "gone", "pending", "unknown"].flatMap((kind) => {
    const n = counts.get(kind);
    return n === undefined ? [] : [`${n} ${kind}`];
  });
  return `${plural(view.runs.length, "run")}: ${parts.join(", ")}`;
}

/** The two sources beside each other; `null` before the local loop wrote a view. */
export function localSources(
  line: LineSnapshot | null,
  local: LocalView | null,
  nowMs: number,
): LocalSources | null {
  if (local === null) return null;
  const rows: SourceRow[] = [];
  if (line !== null)
    rows.push({
      source: "Last tick",
      figure:
        line.load === undefined
          ? "no load read"
          : figureOf(line.load.factor, line.load.binds),
      age: ageOf(Date.parse(line.finishedAt), nowMs),
    });
  rows.push({
    source: "Local view",
    figure:
      "unread" in local.load
        ? figureOf(null, null, local.load.unread)
        : figureOf(local.load.factor, local.load.binds),
    age: ageOf(Date.parse(local.load.readAt), nowMs),
  });
  return {
    rows,
    runs: runsText(local),
    gone: local.runs
      .filter((run) => run.processes === "gone")
      .map((run) => ({
        key: run.id,
        text: `${run.repo} ${run.target} (${run.action}): gone${run.why === null ? "" : `, ${run.why}`}`,
      })),
  };
}
