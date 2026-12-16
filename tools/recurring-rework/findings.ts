/**
 * From tracks to findings. Each scope is judged alone; then, measure by
 * measure, the line is judged without the scopes that warned on it, and only a warning that survives
 * there is a line-wide finding. A scope that warns on both kinds of measure
 * gives a rework finding and a backlog finding, each with its own origin. One
 * finding stands for one origin, however many scopes share it, and has one
 * owner. Changes that claim to repair a
 * finding the replay had already raised are left out, so a repair never
 * reads as fresh rework. Nothing here changes a policy or starts a run.
 */
import type { Change, Decision, Evidence, Pending } from "./evidence.ts";
import { analysePaths, type PathResult, statedReverts } from "./edits.ts";
import { MEASURES, type Phase, phase, startedIn, tile } from "./measures.ts";
import type { Protocol } from "./protocol.ts";
import { type Ctx, type Episode, judgeMeasure, type Track } from "./tracks.ts";

export const LINE = "(line)";

export interface Component {
  /** The scope (or scopes, for a path) the component belongs to. */
  scope: string;
  label: string;
  status: "warning" | "recovered";
  /** The latest window's state: what the signal says now. */
  latest: string;
  /** What would clear it. */
  clears: string;
  /** How many times it warned again after recovering. */
  returns: number;
  /** Each window: whether it could be judged, and what it does to a clear streak. */
  windows: { from: number; judged: boolean; streak: Streak }[];
}
/** A clear window adds to the streak, a reset ends it, any other leaves it. */
export type Streak = "clear" | "reset" | "none";
export interface RepairClaim {
  change: string;
  outcome: Change["outcome"];
  ended: number | null;
  recheck: string;
}
export interface PauseItem {
  id: string;
  kind: Pending["kind"];
  scope: string;
  effect: "would wait" | "continues";
  why: string;
}
export interface Finding {
  id: string;
  kind: "rework" | "backlog";
  origin: string;
  scopes: string[];
  owner: string;
  state: "warning" | "recovered";
  firstSeen: number;
  lastSeen: number;
  raisedAt: number;
  /** How many times it warned again after recovering. */
  returns: number;
  /** No narrower scope warned alone: only the line without the scopes that warned shows it. */
  lineWide: boolean;
  components: Component[];
  /** The latest windows cannot say whether the cause persists. */
  signalMissing: boolean;
  repairs: RepairClaim[];
  acts: Decision[];
  stopInForce: boolean;
  pause: PauseItem[];
}
export interface Analysis {
  ctx: Ctx;
  scopes: Record<string, Track[]>;
  line: Track[] | null;
  paths: PathResult[];
  findings: Finding[];
}

const warned = (t: Track) => t.status !== "none";
/** The states of a window that could be judged; the others say nothing yet. */
const JUDGED = new Set(["worse", "clear", "steady", "undecided"]);
const STREAK: Record<string, Streak> = {
  clear: "clear",
  worse: "reset",
  steady: "reset",
  undo: "reset",
};
const MISSING = new Set([
  "unavailable",
  "sparse",
  "undecided",
  "incomparable",
  "unknown",
  "silent",
]);

function judgeAll(cs: Change[], ctx: Ctx): Track[] {
  return MEASURES.map((m) => judgeMeasure(cs, m, ctx));
}

function clearsTrack(p: Protocol): string {
  return `${p.recoverWindows} consecutive windows, each fully observed, with coverage of at least ${Math.round(p.coverageFloor * 100)}% and ${p.minSample} or more changes, whose upper bound is within ${Math.round(p.recoveryMargin * 100)} points of the baseline`;
}

const CONFLICT_PHASE: Record<string, Phase> = {
  conflict: "working",
  "conflict-waiting": "waiting",
};

/**
 * The conflict cause behind at least half of the conflicts in the worse windows
 * of a conflict measure that warned, counting the conflicts of its own phase.
 */
function causeOf(cs: Change[], tracks: Track[], ctx: Ctx): string | null {
  const conflicts = tracks
    .filter((t) => warned(t) && Object.hasOwn(CONFLICT_PHASE, t.measure))
    .flatMap((t) =>
      t.worse
        .flatMap((i) =>
          startedIn(cs, ctx.judged[i] as Ctx["judged"][number], ctx.cut),
        )
        .flatMap((c) =>
          (c.conflicts ?? []).filter(
            (k) => phase(c, k.at) === CONFLICT_PHASE[t.measure],
          ),
        ),
    );
  const counts = new Map<string, number>();
  for (const k of conflicts)
    if (k.cause) counts.set(k.cause, (counts.get(k.cause) ?? 0) + 1);
  const [top] = [...counts].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  return top && top[1] * 2 >= conflicts.length ? top[0] : null;
}

/** Whether two sets of warning stretches share a window. */
function overlaps(a: Episode[], b: Episode[]): boolean {
  return a.some((x) => b.some((y) => x.from <= y.to && y.from <= x.to));
}

/** A line-wide measure, over the scopes that did not warn on it. */
interface LineTrack {
  track: Track;
  scopes: string[];
}

/** An opposed path is rework, so its scopes are left out of the rework measures only. */
function judgeLine(
  changes: Change[],
  names: string[],
  scopes: Record<string, Track[]>,
  paths: PathResult[],
  ctx: Ctx,
): LineTrack[] {
  const opposed = new Set(
    paths.filter((x) => x.status !== "none").flatMap((x) => x.scopes),
  );
  return MEASURES.flatMap((m, i) => {
    const rest = names.filter(
      (n) =>
        !warned((scopes[n] as Track[])[i] as Track) &&
        !(m.kind === "rework" && opposed.has(n)),
    );
    if (rest.length === 0) return [];
    const cs = changes.filter((c) => rest.includes(c.scope));
    return [{ track: judgeMeasure(cs, m, ctx), scopes: rest }];
  });
}

interface Group {
  kind: Finding["kind"];
  origin: string;
  scopes: Set<string>;
  line: boolean;
  /** Some part came from one scope or one path, not only from the line. */
  narrow: boolean;
  parts: {
    status: Component["status"];
    first: number;
    last: number;
    raisedAt: number;
    component: Component;
  }[];
}

/** A recorded path, else a conflict cause, else the scope (null: the line). */
function originOf(
  path: string | undefined,
  cause: string | null,
  scope: string | null,
): string {
  if (path) return `path:${path}`;
  if (cause) return `cause:${cause}`;
  return scope === null ? "line" : `scope:${scope}`;
}

function partOf(p: Protocol, name: string, t: Track): Group["parts"][number] {
  const status = t.status === "warning" ? "warning" : "recovered";
  return {
    status,
    first: t.first as number,
    last: t.lastWorse as number,
    raisedAt: t.raisedAt as number,
    component: {
      scope: name,
      label: t.label,
      status,
      latest: t.latest,
      clears: clearsTrack(p),
      returns: t.returns,
      windows: t.windows.map((w) => ({
        from: w.from,
        judged: JUDGED.has(w.state),
        streak: STREAK[w.state] ?? "none",
      })),
    },
  };
}

function groupsOf(
  p: Protocol,
  ctx: Ctx,
  changes: Change[],
  scopes: Record<string, Track[]>,
  line: LineTrack[],
  paths: PathResult[],
): Group[] {
  const groups = new Map<string, Group>();
  const add = (
    kind: Finding["kind"],
    origin: string,
    scopeNames: string[],
    isLine: boolean,
    part: Group["parts"][number],
  ) => {
    const id = `${kind}:${origin}`;
    const g = groups.get(id) ?? {
      kind,
      origin,
      scopes: new Set<string>(),
      line: false,
      narrow: false,
      parts: [],
    };
    for (const s of scopeNames) g.scopes.add(s);
    g.line ||= isLine;
    g.narrow ||= !isLine;
    g.parts.push(part);
    groups.set(id, g);
  };
  /** The path that explains a rework warning: warned, and over the same stretch of windows. */
  const opposedIn = (names: string[], live: Track[]) =>
    paths
      .filter(
        (x) =>
          x.status !== "none" &&
          x.scopes.some((s) => names.includes(s)) &&
          live.some((t) => overlaps(x.episodes, t.episodes)),
      )
      .sort(
        (a, b) =>
          b.undos.length - a.undos.length || a.path.localeCompare(b.path),
      )[0];
  const fromTracks = (
    name: string,
    tracks: Track[],
    names: string[],
    cs: Change[],
    isLine: boolean,
  ) => {
    for (const kind of ["rework", "backlog"] as const) {
      const live = tracks.filter((t) => warned(t) && t.kind === kind);
      if (live.length === 0) continue;
      const opposed = kind === "rework" ? opposedIn(names, live) : undefined;
      const cause = causeOf(cs, live, ctx);
      const origin = originOf(opposed?.path, cause, isLine ? null : name);
      for (const t of live)
        add(kind, origin, names, isLine, partOf(p, name, t));
    }
  };
  for (const [name, tracks] of Object.entries(scopes))
    fromTracks(
      name,
      tracks,
      [name],
      changes.filter((c) => c.scope === name),
      false,
    );
  for (const kind of ["rework", "backlog"] as const) {
    const live = line.filter((x) => warned(x.track) && x.track.kind === kind);
    if (live.length === 0) continue;
    const names = [...new Set(live.flatMap((x) => x.scopes))].sort((a, b) =>
      a.localeCompare(b),
    );
    // A cause is read from the conflicts of the changes its own measure judged.
    const conflictScopes =
      live.find((x) => Object.hasOwn(CONFLICT_PHASE, x.track.measure))
        ?.scopes ?? names;
    fromTracks(
      LINE,
      live.map((x) => x.track),
      names,
      changes.filter((c) => conflictScopes.includes(c.scope)),
      true,
    );
  }
  for (const x of paths.filter((y) => y.status !== "none"))
    add("rework", `path:${x.path}`, x.scopes, false, {
      status: x.status === "warning" ? "warning" : "recovered",
      first: x.first as number,
      last: x.lastSeen as number,
      raisedAt: x.raisedAt as number,
      component: {
        scope: x.scopes.join(", "),
        label: `opposing edits at ${x.path}`,
        status: x.status === "warning" ? "warning" : "recovered",
        latest: x.latest,
        clears: `${p.recoverWindows} consecutive observed windows in which the path is edited, every change has its edits collected and no undo occurs`,
        returns: x.returns,
        windows: x.signals.map((w) => ({
          from: w.from,
          judged: w.signal === "undo" || w.signal === "clear",
          streak: STREAK[w.signal] ?? "none",
        })),
      },
    });
  return [...groups.values()];
}

function finding(g: Group, ev: Evidence, p: Protocol): Finding {
  const scopes = [...g.scopes].sort((a, b) => a.localeCompare(b));
  const owner =
    scopes.length === 1 && !g.line ? ev.owners[scopes[0] as string] : undefined;
  const components = g.parts.map((x) => x.component);
  const warning = components.some((c) => c.status === "warning");
  return {
    id: `${g.kind}:${g.origin}`,
    kind: g.kind,
    origin: g.origin,
    scopes,
    owner: owner ?? p.decisionOwner,
    state: warning ? "warning" : "recovered",
    firstSeen: Math.min(...g.parts.map((x) => x.first)),
    lastSeen: Math.max(...g.parts.map((x) => x.last)),
    raisedAt: Math.min(...g.parts.map((x) => x.raisedAt)),
    returns: Math.max(...components.map((c) => c.returns)),
    lineWide: !g.narrow,
    components,
    signalMissing:
      warning &&
      components.some((c) => c.status === "warning" && MISSING.has(c.latest)),
    repairs: [],
    acts: [],
    stopInForce: false,
    pause: [],
  };
}

/** One pass: the findings over the changes that are not excluded. */
export function analyse(
  ev: Evidence,
  p: Protocol,
  excluded: ReadonlySet<string>,
): Analysis {
  const changes = ev.changes.filter((c) => !excluded.has(c.id));
  const ctx: Ctx = { p, cut: ev.cut, ...tile(ev, p) };
  const names = [...new Set(changes.map((c) => c.scope))].sort((a, b) =>
    a.localeCompare(b),
  );
  const scopes = Object.fromEntries(
    names.map((n) => [
      n,
      judgeAll(
        changes.filter((c) => c.scope === n),
        ctx,
      ),
    ]),
  );
  // The baseline windows are history for matching undos; they never warn.
  const paths = analysePaths(changes, ctx.judged, ev.cut, p);
  const judgedLine = judgeLine(changes, names, scopes, paths, ctx);
  const line = judgedLine.length > 0 ? judgedLine.map((x) => x.track) : null;
  const groups = groupsOf(p, ctx, changes, scopes, judgedLine, paths);
  const findings = groups
    .map((g) => finding(g, ev, p))
    .sort((a, b) => a.id.localeCompare(b.id));
  return { ctx, scopes, line, paths, findings };
}

export interface Replay {
  analysis: Analysis;
  /** Changes that named a finding and were left out as its repair. */
  matched: string[];
  /** Claims that matched no finding raised before the change started; counted as ordinary work. */
  unmatched: { change: string; claims: string; why: string }[];
  /** Claims matched when checked whose finding is gone with every matched repair left out: still left out. */
  orphaned: { change: string; claims: string }[];
  statedReverts: ReturnType<typeof statedReverts>;
  unmatchedActs: Decision[];
}

/** The windows after a merge: how many started, and how many could be judged, by the least-served component. */
function sinceMerge(
  f: Finding,
  ended: number,
): { started: number; judged: number } {
  const after = f.components.map((c) =>
    c.windows.filter((w) => w.from >= ended),
  );
  return {
    started: Math.min(...after.map((w) => w.length)),
    judged: Math.min(...after.map((w) => w.filter((x) => x.judged).length)),
  };
}

/** Whether every component shows `need` clear windows in a row after the merge. */
function clearedSince(f: Finding, ended: number, need: number): boolean {
  return f.components.every((c) => {
    let run = 0;
    return c.windows
      .filter((w) => w.from >= ended)
      .some((w) => {
        if (w.streak === "clear") run += 1;
        else if (w.streak === "reset") run = 0;
        return run >= need;
      });
  });
}

function recheck(c: Change, f: Finding, ctx: Ctx): string {
  if (c.outcome !== "merged" || c.ended === null)
    return `not merged (${c.outcome})`;
  const need = ctx.p.recoverWindows;
  const { started, judged } = sinceMerge(f, c.ended);
  if (judged < need)
    return `pending: ${judged} of ${need} windows since the merge could be judged (${started} started${started > judged ? "; the others were unavailable, sparse or had no edits collected" : ""})`;
  if (f.state !== "recovered") return "rechecked: the finding still warns";
  return clearedSince(f, c.ended, need)
    ? "rechecked: the finding has recovered"
    : `rechecked: the finding is not warning, but the windows since the merge do not show ${need} clear in a row`;
}

/**
 * Which claims name a finding already raised when the change started. Claims are
 * taken oldest first, each against a history in which every claim not yet
 * matched, itself included, is ordinary work.
 */
function matchClaims(ev: Evidence, p: Protocol, claims: Change[]) {
  const matched: Change[] = [];
  const unmatched: Replay["unmatched"] = [];
  for (const c of [...claims].sort((a, b) => a.started - b.started)) {
    const history = analyse(ev, p, new Set(matched.map((x) => x.id)));
    const raisedAt = history.findings.find((f) => f.id === c.repairs)?.raisedAt;
    if (raisedAt !== undefined && raisedAt <= c.started) matched.push(c);
    else
      unmatched.push({
        change: c.id,
        claims: c.repairs as string,
        why:
          raisedAt === undefined
            ? "no such finding was raised"
            : "the finding was raised after the change started",
      });
  }
  return { matched, unmatched };
}

export function replay(ev: Evidence, p: Protocol): Replay {
  const claims = ev.changes.filter((c) => c.repairs !== undefined);
  const { matched, unmatched } = matchClaims(ev, p, claims);
  const analysis = analyse(ev, p, new Set(matched.map((c) => c.id)));
  const known = new Set(analysis.findings.map((f) => f.id));
  const orphaned = matched
    .filter((c) => !known.has(c.repairs as string))
    .map((c) => ({ change: c.id, claims: c.repairs as string }));
  for (const f of analysis.findings) {
    f.repairs = matched
      .filter((c) => c.repairs === f.id)
      .map((c) => ({
        change: c.id,
        outcome: c.outcome,
        ended: c.ended,
        recheck: recheck(c, f, analysis.ctx),
      }));
    f.acts = ev.decisions
      .filter((d) => d.finding === f.id)
      .sort((a, b) => a.at - b.at);
    f.stopInForce = f.acts.at(-1)?.act === "stop";
    f.pause =
      f.state === "warning"
        ? ev.pending
            .filter((x) => f.scopes.includes(x.scope))
            .map((x) => pauseOf(x, f))
        : [];
  }
  return {
    analysis,
    matched: matched.map((c) => c.id),
    unmatched,
    orphaned,
    statedReverts: statedReverts(ev.changes),
    unmatchedActs: ev.decisions.filter((d) => !known.has(d.finding)),
  };
}

/** What a scoped pause would do to one piece of pending work. Nothing is paused. */
function pauseOf(x: Pending, f: Finding): PauseItem {
  const base = { id: x.id, kind: x.kind, scope: x.scope };
  if (x.repairs === f.id)
    return { ...base, effect: "continues", why: "it is the linked repair" };
  if (x.kind === "pickup")
    return { ...base, effect: "would wait", why: "a new pickup in the scope" };
  return {
    ...base,
    effect: "continues",
    why: `${x.kind} work empties the queue`,
  };
}
