/**
 * Which ticks the local loop wakes (`local-view.ts`): each thing it reads
 * that a tick would act on is a **condition**, keyed by what it is about,
 * and a condition wakes its repository's tick once while it holds. The view
 * keeps each condition it woke a tick for, with when (`woke`); a condition
 * that no longer holds leaves it, so the same run ending again, or a new
 * hold, wakes again.
 *
 * A launch held for load is the one condition that may wake again while it
 * holds: the tick that was woken may have found the host full once more
 * and held it again, so after the sweep's interval, and only once a tick
 * has held it since the last wake, the loop wakes it again if the gauges
 * now let it start. A run whose processes are gone and a session that ended
 * wake once: the tick that follows records their end, or the sweep does.
 */
import { parseMs } from "../../shared/time.ts";
import type { LocalWake } from "./dashboard-contract.ts";

/** Something the loop read that a tick would act on. */
export interface Condition {
  /** What it is about: `run:<id>`, `session:<id>` or `load:<repo>:<target>`. */
  key: string;
  /** The repository whose tick acts on it: its checkout, as the machine file names it. */
  repo: string;
  why: string;
  /** For a condition that may wake again while it holds: the least time after its last wake, and the start of the newest tick that saw it. */
  again?: { afterMs: number; seenAt: string };
}

/** A tick to ask for: one per repository, with every condition it is for. */
export interface PlannedWake {
  repo: string;
  why: string;
  keys: string[];
}

/** Whether `condition`, last woken at `prior` (absent when never), wakes a tick now. */
function wakesNow(
  condition: Condition,
  prior: string | undefined,
  nowMs: number,
): boolean {
  if (prior === undefined) return true;
  const { again } = condition;
  if (again === undefined) return false;
  const priorMs = parseMs(prior);
  return nowMs - priorMs >= again.afterMs && parseMs(again.seenAt) > priorMs;
}

/** The ticks `conditions` ask for now, given what the previous view woke. */
export function plannedWakes(
  conditions: readonly Condition[],
  woke: Readonly<Record<string, string>>,
  nowMs: number,
): PlannedWake[] {
  const byRepo = new Map<string, PlannedWake>();
  for (const condition of conditions) {
    if (!wakesNow(condition, woke[condition.key], nowMs)) continue;
    const wake = byRepo.get(condition.repo) ?? {
      repo: condition.repo,
      why: "",
      keys: [],
    };
    wake.why =
      wake.why === "" ? condition.why : `${wake.why}; ${condition.why}`;
    wake.keys.push(condition.key);
    byRepo.set(condition.repo, wake);
  }
  return [...byRepo.values()];
}

/**
 * What the view keeps for the next run: each condition that still holds,
 * with when a tick was last woken for it, this run's time for those whose
 * wake recorded. A condition never woken, or whose wake did not record, is
 * left out, so the next run wakes it.
 */
export function nextWoke(
  conditions: readonly Condition[],
  woke: Readonly<Record<string, string>>,
  recorded: readonly string[],
  nowIso: string,
): Record<string, string> {
  const done = new Set(recorded);
  const next: Record<string, string> = {};
  for (const { key } of conditions) {
    const prior = woke[key];
    if (done.has(key)) next[key] = nowIso;
    else if (prior !== undefined) next[key] = prior;
  }
  return next;
}

/** The planned wakes as a run without `--apply` reports them. */
export function wouldWake(planned: readonly PlannedWake[]): LocalWake[] {
  return planned.map(({ repo, why }) => ({ repo, why, outcome: "would wake" }));
}
