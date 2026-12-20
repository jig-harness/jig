/**
 * The epic priority rule. One rule for every
 * epic, so a sweep produces priorities that mean the same thing everywhere:
 *
 * 1. An open child on the critical path takes the epic's priority.
 * 2. Every other open child sits one step below it (never below Low).
 * 3. A reasoned override from the plan replaces 1–2 for that child.
 * 4. A blocker is never less urgent than anything it blocks — propagated
 *    backwards through the graph AFTER overrides, so an override cannot
 *    re-introduce a priority inversion.
 *
 * The priority facet's scale: 1 Urgent, 2 High, 3 Medium, 4 Low (0 = none — never an
 * output; an epic without a priority is an error the caller must resolve).
 */

import { byCode } from "./order.ts";
import { Defect } from "../../../../../../plugin/shared/errors.ts";
import { bands, criticalPath, type Edge, restrict } from "./graph.ts";
import { PRIORITY_NAMES } from "./model.ts";

export interface Derived {
  priority: number;
  reason: string;
}

const validPriority = (n: number): boolean =>
  Number.isInteger(n) && n >= 1 && n <= 4;

/** Every node's priority before overrides and propagation: the critical path takes the epic's, the rest one step below. */
function ruleDefaults(
  epicPriority: number,
  nodes: string[],
  onPath: Set<string>,
): Map<string, Derived> {
  const offPath = Math.min(epicPriority + 1, 4);
  const out = new Map<string, Derived>();
  for (const n of nodes) {
    out.set(
      n,
      onPath.has(n)
        ? {
            priority: epicPriority,
            reason: "critical path — takes the epic priority",
          }
        : {
            priority: offPath,
            reason: "off the critical path — one step below the epic",
          },
    );
  }
  return out;
}

function applyOverrides(
  out: Map<string, Derived>,
  overrides: Array<{ issue: string; priority: number; reason: string }>,
): void {
  for (const o of overrides) {
    if (!out.has(o.issue)) continue;
    if (!validPriority(o.priority))
      throw new Defect(
        `override for ${o.issue}: priority must be 1–4, got ${o.priority}`,
      );
    out.set(o.issue, {
      priority: o.priority,
      reason: `override — ${o.reason}`,
    });
  }
}

/** Raise each blocker to the urgency of the most urgent issue it blocks. */
function propagate(
  out: Map<string, Derived>,
  nodes: string[],
  edges: Edge[],
): void {
  // Reverse band order: every successor is settled before its blockers.
  const succ = new Map<string, string[]>(nodes.map((n) => [n, []]));
  for (const e of edges) succ.get(e.from)?.push(e.to);
  for (const band of bands(nodes, edges).reverse()) {
    for (const n of band) {
      let cur = out.get(n) as Derived;
      for (const s of (succ.get(n) ?? []).slice().sort(byCode)) {
        const sp = (out.get(s) as Derived).priority;
        if (sp < cur.priority) {
          cur = {
            priority: sp,
            reason: `blocks ${s} (${PRIORITY_NAMES[sp]}) — a blocker is never less urgent than what it blocks`,
          };
          out.set(n, cur);
        }
      }
    }
  }
}

export function derivePriorities(input: {
  epicPriority: number;
  nodes: string[];
  edges: Edge[];
  weight: (n: string) => number;
  overrides: Array<{ issue: string; priority: number; reason: string }>;
}): Map<string, Derived> {
  const { epicPriority, nodes, weight, overrides } = input;
  if (!validPriority(epicPriority))
    throw new Defect(
      `epic priority must be 1–4 (Urgent–Low), got ${epicPriority} — set the epic's priority first (plan.epicPriority)`,
    );
  const edges = restrict(nodes, input.edges);
  const onPath = new Set(criticalPath(nodes, edges, weight).path);
  const out = ruleDefaults(epicPriority, nodes, onPath);
  applyOverrides(out, overrides);
  propagate(out, nodes, edges);
  return out;
}
