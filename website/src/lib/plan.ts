/**
 * A profile's plan: every module in the order to adopt it, with the level the
 * profile aims for (or the condition under which it applies), or no level
 * when the profile leaves the module for later.
 */
import { modules, profiles } from "./data/index.ts";
import { LEVEL_NAME, type Level } from "./data/modules.ts";
import { levelRank } from "./presentation.ts";

interface PlanRow {
  id: string;
  title: string;
  /** Absent when the profile sets no target for the module. */
  level?: Level;
  label: string;
  rank: number;
  /** The condition a conditional target has; empty for the others. */
  when: string;
}

export interface Plan {
  id: string;
  name: string;
  all: PlanRow[];
}

export function plans(): Plan[] {
  const p = profiles();
  const title = new Map(modules().map((m) => [m.id, m.title]));
  return p.profiles.map((prof) => ({
    id: prof.id,
    name: prof.name,
    all: p.order.map((id) => {
      const target = prof.targets[id];
      const cond = prof.conditional[id];
      const level = target ?? cond?.level;
      return {
        id,
        title: title.get(id) ?? id,
        level,
        label: level ? LEVEL_NAME[level] : "",
        rank: level ? levelRank(level) : 0,
        when: !target && cond ? cond.when : "",
      };
    }),
  }));
}
