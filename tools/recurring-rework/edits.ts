/**
 * Opposing edits. Change B undoes change A when, at the same path and later,
 * B removes lines A added and puts back lines A removed, reversing at least
 * the declared share of A's lines. Two changes touching the same path is
 * overlap and nothing more: it is counted and never called an undo.
 *
 * Undos are kept apart by what they are: a stated revert (B names A in
 * `reverts`), a self-correction (the same owner) and an opposed undo (a
 * different owner). Only opposed undos warn.
 */
import type { Change, Edit } from "./evidence.ts";
import { startedIn, type Win } from "./measures.ts";
import type { Protocol } from "./protocol.ts";

export type UndoKind = "opposed" | "self" | "revert";
export interface Undo {
  /** The change undone, and the change that undid it. */
  a: string;
  b: string;
  at: number;
  kind: UndoKind;
}
/** What a window shows of a path; only `clear` moves it toward recovery. */
export type Signal = "undo" | "clear" | "silent" | "unknown";
export interface PathResult {
  path: string;
  scopes: string[];
  changes: number;
  /** Pairs of changes that touched the path without one undoing the other. */
  overlap: number;
  undos: Undo[];
  status: "none" | "warning" | "recovered";
  first?: number;
  lastSeen?: number;
  raisedAt?: number;
  latest: Signal;
}

/** The share of A's lines that B reverses. */
function reversedShare(a: Edit, b: Edit): number {
  const total = a.added.length + a.removed.length;
  if (total === 0) return 0;
  const removed = new Set(b.removed);
  const added = new Set(b.added);
  const n =
    a.added.filter((h) => removed.has(h)).length +
    a.removed.filter((h) => added.has(h)).length;
  return n / total;
}

interface Touch {
  change: Change;
  edit: Edit;
}
const pairKey = (a: string, b: string): string =>
  a < b ? `${a}|${b}` : `${b}|${a}`;

/** The undo of `a` that `b` makes, if it reverses enough of a's lines. */
function undoOf(a: Touch, b: Touch, p: Protocol): Undo | null {
  const share = reversedShare(a.edit, b.edit);
  if (share === 0 || share < p.opposing.minReversedShare) return null;
  const kind: UndoKind =
    b.change.reverts?.change === a.change.id
      ? "revert"
      : a.change.owner === b.change.owner
        ? "self"
        : "opposed";
  return { a: a.change.id, b: b.change.id, at: b.edit.at, kind };
}

function undosAt(
  touches: Touch[],
  p: Protocol,
): { undos: Undo[]; pairs: number } {
  const sorted = [...touches].sort((x, y) => x.edit.at - y.edit.at);
  const found = new Map<string, Undo>();
  const pairs = new Set<string>();
  for (const [i, a] of sorted.entries())
    for (const b of sorted
      .slice(i + 1)
      .filter((x) => x.change.id !== a.change.id)) {
      pairs.add(pairKey(a.change.id, b.change.id));
      const key = `${a.change.id}>${b.change.id}`;
      const undo =
        b.edit.at > a.edit.at && !found.has(key) ? undoOf(a, b, p) : null;
      if (undo) found.set(key, undo);
    }
  const undone = new Set([...found.values()].map((u) => pairKey(u.a, u.b)));
  return { undos: [...found.values()], pairs: pairs.size - undone.size };
}

/** What a window shows of a path. */
function signalIn(
  undos: Undo[],
  w: Win,
  collected: boolean,
  edited: boolean,
): Signal {
  if (undos.length > 0) return "undo";
  if (!w.observed || !collected) return "unknown";
  return edited ? "clear" : "silent";
}

interface Streaks {
  count: number;
  clear: number;
  warning: boolean;
}

/** Not warning: count opposed undos until enough of them warn the path. */
function arm(
  path: PathResult,
  s: Streaks,
  w: Win,
  undos: Undo[],
  p: Protocol,
): void {
  s.count += undos.filter((u) => u.kind === "opposed").length;
  if (s.count < p.opposing.minUndos) return;
  s.warning = true;
  path.first ??= w.from;
  path.raisedAt ??= w.to;
  path.lastSeen = w.from;
}

/** Warning: an undo keeps it, enough clear windows in a row recover it. */
function hold(
  path: PathResult,
  s: Streaks,
  w: Win,
  signal: Signal,
  p: Protocol,
): void {
  if (signal === "undo") {
    path.lastSeen = w.from;
    s.clear = 0;
  } else if (signal === "clear" && ++s.clear >= p.recoverWindows) {
    s.warning = false;
    s.count = 0;
    s.clear = 0;
  }
}

/** Walk the windows once for a path: when it warns, last shows an undo, and recovers. */
function walk(
  path: PathResult,
  all: Win[],
  changes: Change[],
  cut: number,
  p: Protocol,
  edited: number[],
): void {
  const scoped = changes.filter((c) => path.scopes.includes(c.scope));
  const s: Streaks = { count: 0, clear: 0, warning: false };
  for (const w of all) {
    const within = (t: number) =>
      Math.min(t, cut - 1) >= w.from && Math.min(t, cut - 1) < w.to;
    const undos = path.undos.filter((u) => within(u.at));
    const collected = startedIn(scoped, w, cut).every(
      (c) => c.edits !== undefined,
    );
    path.latest = signalIn(undos, w, collected, edited.some(within));
    if (s.warning) hold(path, s, w, path.latest, p);
    else arm(path, s, w, undos, p);
  }
  path.status =
    path.first === undefined ? "none" : s.warning ? "warning" : "recovered";
}

/** Every path touched by at least two changes, with its undos and its state. */
export function analysePaths(
  changes: Change[],
  all: Win[],
  cut: number,
  p: Protocol,
): PathResult[] {
  const byPath = new Map<string, Touch[]>();
  for (const change of changes)
    for (const edit of change.edits ?? [])
      byPath.set(edit.path, [
        ...(byPath.get(edit.path) ?? []),
        { change, edit },
      ]);
  const results: PathResult[] = [];
  for (const [path, touches] of [...byPath].sort(([x], [y]) =>
    x.localeCompare(y),
  )) {
    const ids = new Set(touches.map((t) => t.change.id));
    if (ids.size < 2) continue;
    const { undos, pairs } = undosAt(touches, p);
    const result: PathResult = {
      path,
      scopes: [...new Set(touches.map((t) => t.change.scope))].sort(),
      changes: ids.size,
      overlap: pairs,
      undos,
      status: "none",
      latest: "silent",
    };
    walk(
      result,
      all,
      changes,
      cut,
      p,
      touches.map((t) => t.edit.at),
    );
    results.push(result);
  }
  return results;
}

/** Reverts a change states outright, whatever lines they touched. */
export const statedReverts = (changes: Change[]) =>
  changes.flatMap((c) =>
    c.reverts
      ? [{ change: c.id, reverts: c.reverts.change, reason: c.reverts.reason }]
      : [],
  );
