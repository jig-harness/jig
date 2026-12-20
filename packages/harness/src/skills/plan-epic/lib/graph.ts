/**
 * Precedence-graph primitives over an epic's OPEN children: cycle detection,
 * topological bands, and the size-weighted critical path. Every function is
 * pure and deterministic — ties break on identifier order — so the same
 * graph always renders the same plan.
 */

import { Defect } from "../../../../../../plugin/shared/errors.ts";

export interface Edge {
  from: string;
  to: string;
}

/** Size facet value → relative weight. A missing size weighs as `medium` (lint flags it). */
const SIZE_POINTS: Record<string, number> = {
  xs: 1,
  small: 2,
  medium: 4,
  large: 8,
  xl: 16,
};
export const DEFAULT_POINTS = SIZE_POINTS.medium as number;

/** The weight of a size facet value; a missing or unknown one weighs as `medium`. */
export function pointsOf(size: string | null): number {
  return size !== null && Object.hasOwn(SIZE_POINTS, size)
    ? (SIZE_POINTS[size] as number)
    : DEFAULT_POINTS;
}

const byId = (a: string, b: string) => a.localeCompare(b);

/** Edges restricted to `nodes`, de-duplicated, in a stable order. */
export function restrict(nodes: Iterable<string>, edges: Edge[]): Edge[] {
  const set = new Set(nodes);
  const seen = new Set<string>();
  const out: Edge[] = [];
  for (const e of edges) {
    if (!set.has(e.from) || !set.has(e.to) || e.from === e.to) continue;
    const k = `${e.from}>${e.to}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(e);
  }
  return out.sort((a, b) => byId(a.from, b.from) || byId(a.to, b.to));
}

function adjacency(nodes: string[], edges: Edge[]) {
  const succ = new Map<string, string[]>(nodes.map((n) => [n, []]));
  const pred = new Map<string, string[]>(nodes.map((n) => [n, []]));
  for (const e of restrict(nodes, edges)) {
    succ.get(e.from)?.push(e.to);
    pred.get(e.to)?.push(e.from);
  }
  return { succ, pred };
}

/** A cycle as a closed path (first node repeated last), or null when acyclic. */
export function findCycle(nodes: string[], edges: Edge[]): string[] | null {
  const { succ } = adjacency(nodes, edges);
  const color = new Map<string, 0 | 1 | 2>(nodes.map((n) => [n, 0]));
  const stack: string[] = [];
  const visit = (n: string): string[] | null => {
    color.set(n, 1);
    stack.push(n);
    for (const m of (succ.get(n) ?? []).slice().sort(byId)) {
      if (color.get(m) === 1) return [...stack.slice(stack.indexOf(m)), m];
      if (color.get(m) === 0) {
        const c = visit(m);
        if (c) return c;
      }
    }
    stack.pop();
    color.set(n, 2);
    return null;
  };
  for (const n of nodes.slice().sort(byId)) {
    if (color.get(n) === 0) {
      const c = visit(n);
      if (c) return c;
    }
  }
  return null;
}

/**
 * Tarjan's algorithm: every strongly-connected component of `edges` restricted
 * to `nodes`, each as a sorted array (self-edges are stripped by {@link
 * restrict} before this ever sees them, same as every other graph primitive
 * here). A component of size 1 is acyclic; any component of size ≥ 2 means
 * every edge between two of its members lies on some cycle — strong
 * connectivity gives a path back from `to` to `from` for any edge `from→to`
 * inside it, and that path plus the edge itself closes a cycle. Unlike
 * {@link findCycle}, which
 * stops at the first cycle it meets, this finds ALL of them in one pass —
 * needed wherever "does this edge sit on a cycle" must hold even when a
 * different, unrelated cycle elsewhere in the graph would make a
 * single-cycle search stop looking too soon.
 */
export function stronglyConnectedComponents(
  nodes: string[],
  edges: Edge[],
): string[][] {
  const { succ } = adjacency(nodes, edges);
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const result: string[][] = [];

  const strongconnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of (succ.get(v) ?? []).slice().sort(byId)) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(
          v,
          Math.min(lowlink.get(v) as number, lowlink.get(w) as number),
        );
      } else if (onStack.has(w)) {
        lowlink.set(
          v,
          Math.min(lowlink.get(v) as number, indices.get(w) as number),
        );
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop() as string;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      result.push(comp.sort(byId));
    }
  };

  for (const n of nodes.slice().sort(byId)) {
    if (!indices.has(n)) strongconnect(n);
  }
  return result;
}

/**
 * Longest-path layering: band 0 has no predecessor, band k's items have their
 * latest predecessor in band k-1. A band is a readability summary, never an
 * execution barrier — an item starts when its OWN predecessors land.
 * Throws on a cycle; callers run {@link findCycle} first.
 */
export function bands(nodes: string[], edges: Edge[]): string[][] {
  const { pred } = adjacency(nodes, edges);
  const level = new Map<string, number>();
  const resolving = new Set<string>();
  const levelOf = (n: string): number => {
    const known = level.get(n);
    if (known !== undefined) return known;
    if (resolving.has(n)) throw new Defect(`cycle through ${n}`);
    resolving.add(n);
    const l = Math.max(-1, ...(pred.get(n) ?? []).map(levelOf)) + 1;
    resolving.delete(n);
    level.set(n, l);
    return l;
  };
  const out: string[][] = [];
  for (const n of nodes) {
    const l = levelOf(n);
    const band = out[l] ?? [];
    band.push(n);
    out[l] = band;
  }
  return out.map((b) => b.sort(byId));
}

/** Each node's heaviest chain ending at it, and the predecessor that chain came through. */
function chainWeights(
  order: string[],
  pred: Map<string, string[]>,
  weight: (n: string) => number,
): { best: Map<string, number>; via: Map<string, string | null> } {
  const best = new Map<string, number>();
  const via = new Map<string, string | null>();
  for (const n of order) {
    let top: string | null = null;
    for (const p of (pred.get(n) ?? []).slice().sort(byId)) {
      if (top === null || (best.get(p) as number) > (best.get(top) as number))
        top = p;
    }
    best.set(n, weight(n) + (top === null ? 0 : (best.get(top) as number)));
    via.set(n, top);
  }
  return { best, via };
}

/** The maximum-weight chain; ties prefer the lexicographically smaller identifier. */
export function criticalPath(
  nodes: string[],
  edges: Edge[],
  weight: (n: string) => number,
): { path: string[]; weight: number } {
  if (nodes.length === 0) return { path: [], weight: 0 };
  const { pred } = adjacency(nodes, edges);
  const order = bands(nodes, edges).flat();
  const { best, via } = chainWeights(order, pred, weight);
  let end = order.slice().sort(byId)[0] as string;
  for (const n of order.slice().sort(byId)) {
    if ((best.get(n) as number) > (best.get(end) as number)) end = n;
  }
  const path: string[] = [];
  for (let cur: string | null = end; cur !== null; cur = via.get(cur) ?? null)
    path.unshift(cur);
  return { path, weight: best.get(end) as number };
}
