import { candidates } from "./mergeData";
import { items } from "./model";
import { name as you } from "./Profile";

export const scenes = {
  overview: "Overview",
  ready: "Ready",
  unchecked: "Needs a check",
  hub: "Hub received request",
  dispatch: "Dispatcher assigned",
  checking: "Agent checking",
  findings: "Two findings",
  waiting: "Switch off",
  enabled: "Switch on",
  pushed: "New commit",
  restricted: "Now protected",
  protected: "Protected files",
  hold: "On hold",
  unknown: "Sent",
  merged: "Merged",
  changed: "Changed",
  queue: "Branch order",
  empty: "Empty",
  offline: "Hub offline",
};
export type Scene = keyof typeof scenes;
export type Phase =
  | Exclude<Scene, "overview" | "queue" | "empty" | "offline">
  | "queued"
  | "stale"
  | "recheck";
export const labels: Record<Phase, string> = {
  ready: "Ready",
  unchecked: "Needs a check",
  hub: "Hub received request",
  dispatch: "Dispatcher assigned",
  checking: "Agent checking",
  findings: "Problems found",
  waiting: "Waiting",
  enabled: "Auto-merge on",
  pushed: "Switch ended",
  restricted: "Switch ended",
  protected: "Protected files",
  hold: "On hold",
  unknown: "Checking GitHub",
  merged: "Merged",
  changed: "Changed",
  queued: "In line",
  stale: "Report stale",
  recheck: "Checking again",
};
export type Entry = {
  phase: Phase;
  /** The evidence state to restore if a request is withdrawn before it starts. */
  beforeRequest?: Phase;
  by?: string;
  auto?: boolean;
  running?: boolean;
  position?: number;
  dependency?: boolean;
  moved?: boolean;
  protected?: boolean;
};
export type Board = Record<number, Entry>;
export const pulls = items.filter((r) => r.pr);
export const proof = candidates(items);
export const canRequest = (p: Phase) =>
  ["ready", "unchecked", "protected", "restricted"].includes(p);
export const canEnable = (p: Phase) =>
  ["waiting", "pushed", "changed", "recheck"].includes(p);
const active = (p: Phase) =>
  ["hub", "dispatch", "checking", "unknown", "queued"].includes(p);
const peer = "Kit";
function initialPhase(item: (typeof pulls)[number]): Phase {
  if (item.host === "Pine") return "stale";
  if (item.issue === 46) return "hold";
  if (item.issue === 87) return "unchecked";
  if (item.issue === 88) return "protected";
  return proof.some((r) => r.issue === item.issue) ? "ready" : "waiting";
}
function initialEntry(item: (typeof pulls)[number]): Entry {
  const phase = initialPhase(item);
  return {
    phase,
    protected: phase === "protected" || phase === "restricted",
  };
}
export function start(scene: Scene): Board {
  const board: Board = {};
  for (const item of pulls) board[item.issue] = initialEntry(item);
  if (scene !== "queue") board[90] = { phase: "enabled", by: peer, auto: true };
  if (scene === "queue") {
    board[83] = { phase: "checking", auto: true, by: peer, position: 1 };
    board[88] = { phase: "queued", auto: true, by: you, position: 2 };
    board[42] = { phase: "queued", auto: true, by: peer, position: 3 };
  } else if (scene === "empty") {
    for (const row of pulls) board[row.issue] = { phase: "waiting" };
  } else if (scene !== "offline" && scene !== "overview") {
    // Each sample uses the same selected change so differences are easy to see.
    board[83] = sampleEntry(scene);
    if (scene === "merged") recheck(board, 83);
  }
  return board;
}
function sampleEntry(phase: Phase): Entry {
  return {
    phase,
    protected: phase === "protected" || phase === "restricted",
    dependency: phase === "waiting" || phase === "enabled",
    moved: phase === "changed" || phase === "pushed",
    auto: phase === "enabled",
    by: [
      "enabled",
      "hub",
      "dispatch",
      "checking",
      "unknown",
      "merged",
    ].includes(phase)
      ? peer
      : undefined,
  };
}
function siblings(id: number) {
  const item = pulls.find((r) => r.issue === id);
  // All fixture targets are main. Include hidden hosts in branch order.
  return pulls.filter((r) => r.repo === item?.repo).map((r) => r.issue);
}
export function line(b: Board, id: number) {
  return siblings(id)
    .filter((n) => active(b[n].phase))
    .sort(
      (a, c) =>
        Number(b[a].phase === "queued") - Number(b[c].phase === "queued") ||
        Number(!!b[a].auto) - Number(!!b[c].auto) ||
        (b[a].position ?? 0) - (b[c].position ?? 0),
    );
}
function lastPosition(b: Board, id: number) {
  return Math.max(0, ...line(b, id).map((n) => b[n].position ?? 0));
}
function recheck(b: Board, id: number) {
  for (const n of siblings(id)) {
    const e = b[n];
    if (canRequest(e.phase))
      b[n] = { ...e, beforeRequest: e.phase, phase: "recheck", running: true };
    if (id === 90 && e.dependency)
      b[n] = { ...e, dependency: false, running: e.phase === "enabled" };
  }
}
export type Signal =
  | "request"
  | "acknowledge"
  | "enable"
  | "cancel"
  | "dispatch"
  | "check"
  | "pass"
  | "fail"
  | "github"
  | "clear"
  | "move"
  | "lift"
  | "run";
function request(board: Board, id: number, acknowledged: boolean): Entry {
  const e = board[id];
  if (!canRequest(e.phase) || !!e.protected !== acknowledged) return e;
  const busy = line(board, id).length > 0;
  const phase = busy ? "queued" : "hub";
  return {
    ...e,
    beforeRequest: e.phase,
    phase,
    by: you,
    running: true,
    position: lastPosition(board, id) + 1,
  };
}
function cancel(e: Entry, id: number): Entry {
  if (!automatic(e)) return e;
  const original = pulls.find((r) => r.issue === id);
  const phase = e.moved
    ? "waiting"
    : (e.beforeRequest ?? (original ? initialPhase(original) : "waiting"));
  return {
    ...e,
    phase,
    protected: phase === "protected" || phase === "restricted",
    beforeRequest: undefined,
    auto: false,
    by: undefined,
    running: false,
  };
}
function completeRecheck(e: Entry): Entry {
  const phase = e.beforeRequest ?? "ready";
  return {
    ...e,
    phase,
    beforeRequest: undefined,
    running: false,
    protected: phase === "protected" || phase === "restricted",
  };
}
function checkResult(e: Entry, event: "pass" | "fail"): Entry {
  if (e.phase === "recheck" && event === "pass") return completeRecheck(e);
  if (e.phase === "checking")
    return {
      ...e,
      phase: event === "pass" ? "unknown" : "findings",
      running: event === "pass",
    };
  return e;
}
function result(board: Board, id: number, event: Signal): Entry {
  const e = board[id];
  switch (event) {
    case "pass":
    case "fail":
      return checkResult(e, event);
    case "github":
      if (e.phase === "unknown")
        return { ...e, phase: "merged", running: false };
      break;
    case "clear":
      if (e.phase === "enabled" && !e.dependency)
        return {
          ...e,
          phase: "queued",
          position: lastPosition(board, id) + 1,
          running: true,
        };
      break;
    case "run":
      if (active(e.phase) || e.phase === "enabled")
        return { ...e, running: true };
      break;
  }
  return e;
}
function transition(board: Board, id: number, event: Signal): Entry {
  const e = board[id];
  switch (event) {
    case "dispatch":
      return e.phase === "hub" ? { ...e, phase: "dispatch" } : e;
    case "check":
      return e.phase === "dispatch" ? { ...e, phase: "checking" } : e;
    case "move":
      return canRequest(e.phase) ? { ...e, phase: "changed", moved: true } : e;
    case "acknowledge":
    case "request":
      return request(board, id, event === "acknowledge");
    case "enable":
      return canEnable(e.phase) && !e.protected
        ? { ...e, phase: "enabled", auto: true, by: you, running: true }
        : e;
    case "cancel":
      return cancel(e, id);
    case "lift":
      return e.phase === "hold"
        ? { ...e, phase: "waiting", dependency: false }
        : e;
    default:
      return result(board, id, event);
  }
}
export function change(board: Board, id: number, event: Signal): Board {
  const next = transition(board, id, event);
  if (next === board[id]) return board;
  const b: Board = { ...board, [id]: next };
  if (next.phase === "merged") recheck(b, id);
  const first = line(b, id)[0];
  if (first && b[first].phase === "queued")
    b[first] = { ...b[first], phase: "hub", running: true };
  return b;
}
export function automatic(e: Entry) {
  return ["enabled", "queued", "hub", "dispatch", "checking"].includes(e.phase);
}
