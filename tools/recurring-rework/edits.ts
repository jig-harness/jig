/**
 * Opposing edits. Change B undoes change A when, at the same path and later,
 * B removes A's added lines and puts back A's removed lines, and reverses at
 * least the declared share of each side A has: of A's added lines, those B
 * removes; of A's removed lines, those B puts back. Where A only added (or
 * only removed), the one side decides. A rewrite that replaces A's lines with
 * other lines reverses one side only, so it is no undo. Two changes touching
 * the same path is overlap and nothing more: it is counted and never called
 * an undo. A change counts at most one undo per path: the change it names in
 * `reverts` if it undoes that one, else the latest change it undoes.
 *
 * Undos are kept apart by what they are: a stated revert (B names A in
 * `reverts`), a self-correction (the same owner) and an opposed undo (a
 * different owner). Only opposed undos warn.
 */
import type { Change, Edit } from "./evidence.ts";
import { startedIn, type Win } from "./measures.ts";
import type { Protocol } from "./protocol.ts";
import type { Episode } from "./tracks.ts";

export type UndoKind = "opposed" | "self" | "revert";
export interface Undo {
  /** The change undone, and the change that undid it. */
  a: string;
  b: string;
  at: number;
  kind: UndoKind;
}
/**
 * What a window shows of a path; only `clear` moves it toward recovery. `undo`
 * is an undo between different owners: a stated revert or a person correcting
 * their own change is an edit, so a window holding only those is `clear`.
 */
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
  /** Each stretch of warning, by window start. */
  episodes: Episode[];
  raisedAt?: number;
  /** How many times it warned again after recovering. */
  returns: number;
  latest: Signal;
  /** What each window showed, oldest first. */
  signals: { from: number; signal: Signal }[];
}

/** How many of `lines` have their own occurrence in `by`: a repeated line counts once per copy. */
function matching(lines: string[], by: string[]): number {
  const left = new Map<string, number>();
  for (const h of by) left.set(h, (left.get(h) ?? 0) + 1);
  let n = 0;
  for (const h of lines) {
    const have = left.get(h) ?? 0;
    if (have === 0) continue;
    left.set(h, have - 1);
    n += 1;
  }
  return n;
}

/** Whether B reverses the declared share of each side A's edit has. */
function reverses(a: Edit, b: Edit, min: number): boolean {
  const sides = [
    { lines: a.added, by: b.removed },
    { lines: a.removed, by: b.added },
  ].filter((x) => x.lines.length > 0);
  const hits = sides.map((x) => matching(x.lines, x.by));
  return (
    hits.some((n) => n > 0) &&
    sides.every((x, i) => (hits[i] as number) / x.lines.length >= min)
  );
}

interface Touch {
  change: Change;
  edit: Edit;
}
const pairKey = (a: string, b: string): string =>
  a < b ? `${a}|${b}` : `${b}|${a}`;

interface Candidate {
  undo: Undo;
  /** When the undone edit was made. */
  of: number;
}

/** The undo `b` makes of `a`, if it reverses enough of a's lines. */
function candidate(a: Touch, b: Touch, p: Protocol): Candidate | null {
  if (b.edit.at <= a.edit.at) return null;
  if (!reverses(a.edit, b.edit, p.opposing.minReversedShare)) return null;
  const kind: UndoKind =
    b.change.reverts?.change === a.change.id
      ? "revert"
      : a.change.owner === b.change.owner
        ? "self"
        : "opposed";
  const undo = { a: a.change.id, b: b.change.id, at: b.edit.at, kind };
  return { undo, of: a.edit.at };
}

/** One undo for an undoing change: the one it names, else the latest it undoes. */
function chosen(all: Candidate[]): Undo {
  const named = all.find((c) => c.undo.kind === "revert");
  const latest = [...all].sort(
    (x, y) => y.of - x.of || y.undo.a.localeCompare(x.undo.a),
  );
  return (named ?? (latest[0] as Candidate)).undo;
}

function undosAt(
  touches: Touch[],
  p: Protocol,
): { undos: Undo[]; pairs: number } {
  const sorted = [...touches].sort((x, y) => x.edit.at - y.edit.at);
  const pairs = new Set<string>();
  const matched = new Set<string>();
  const byUndoer = new Map<string, Candidate[]>();
  for (const [i, a] of sorted.entries())
    for (const b of sorted
      .slice(i + 1)
      .filter((x) => x.change.id !== a.change.id)) {
      pairs.add(pairKey(a.change.id, b.change.id));
      const found = candidate(a, b, p);
      if (!found) continue;
      matched.add(pairKey(a.change.id, b.change.id));
      byUndoer.set(b.change.id, [...(byUndoer.get(b.change.id) ?? []), found]);
    }
  const undos = [...byUndoer.values()].map(chosen).sort((x, y) => x.at - y.at);
  return { undos, pairs: pairs.size - matched.size };
}

/** What a window shows of a path. */
function signalIn(
  undos: Undo[],
  w: Win,
  collected: boolean,
  edited: boolean,
): Signal {
  if (!w.observed || !collected) return "unknown";
  if (undos.length > 0) return "undo";
  return edited ? "clear" : "silent";
}

interface Streaks {
  count: number;
  clear: number;
  warning: boolean;
}

/** Not warning: count the opposed undos until enough warn the path; clear windows in a row forget them. */
function arm(
  path: PathResult,
  s: Streaks,
  w: Win,
  undos: Undo[],
  p: Protocol,
): void {
  if (path.latest === "undo") s.clear = 0;
  else if (path.latest === "clear" && ++s.clear >= p.recoverWindows) {
    s.count = 0;
    s.clear = 0;
  }
  if (path.latest === "undo") s.count += undos.length;
  if (s.count < p.opposing.minUndos) return;
  s.warning = true;
  if (path.first !== undefined) path.returns += 1;
  path.first ??= w.from;
  path.raisedAt ??= w.to;
  path.lastSeen = w.from;
  path.episodes.push({ from: w.from, to: w.from });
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
    (path.episodes.at(-1) as Episode).to = w.from;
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
    const opposed = undos.filter((u) => u.kind === "opposed");
    const collected = startedIn(scoped, w, cut).every(
      (c) => c.edits !== undefined,
    );
    path.latest = signalIn(opposed, w, collected, edited.some(within));
    path.signals.push({ from: w.from, signal: path.latest });
    if (s.warning) hold(path, s, w, path.latest, p);
    else arm(path, s, w, opposed, p);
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
      scopes: [...new Set(touches.map((t) => t.change.scope))].sort((a, b) =>
        a.localeCompare(b),
      ),
      changes: ids.size,
      overlap: pairs,
      undos,
      status: "none",
      returns: 0,
      episodes: [],
      latest: "silent",
      signals: [],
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
