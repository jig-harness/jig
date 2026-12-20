import { items } from "./model";
import { candidates } from "./mergeData";

export const scenes = {
  overview: "Overview",
  ready: "Ready",
  unchecked: "Needs a check",
  checking: "Checking",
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
  checking: "Checking",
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
export const active = (p: Phase) =>
  ["checking", "unknown", "queued"].includes(p);
export const you = "River";
const peer = "Kit";
export function start(scene: Scene): Board {
  const board: Board = {};
  for (const item of pulls) {
    const phase =
      item.host === "Pine"
        ? "stale"
        : item.issue === 46
          ? "hold"
          : proof.some((r) => r.issue === item.issue)
            ? "ready"
            : "waiting";
    board[item.issue] = { phase };
  }
  if (scene !== "queue") board[90] = { phase: "enabled", by: peer, auto: true };
  board[87] = { phase: "unchecked" };
  board[88] = { phase: "protected", protected: true };
  if (scene === "queue") {
    for (const [i, id] of [83, 88, 42].entries()) {
      board[id] = {
        phase: i ? "queued" : "checking",
        auto: true,
        by: i === 1 ? you : peer,
        position: i + 1,
      };
    }
  } else if (scene === "empty") {
    for (const row of pulls) board[row.issue] = { phase: "waiting" };
  } else if (scene !== "offline" && scene !== "overview") {
    // Each sample uses the same selected change so differences are easy to see.
    const phase = scene;
    board[83] = {
      phase,
      protected: phase === "protected" || phase === "restricted",
      dependency: phase === "waiting" || phase === "enabled",
      moved: phase === "changed" || phase === "pushed",
      auto: phase === "enabled",
      by: ["enabled", "checking", "unknown", "merged"].includes(phase)
        ? peer
        : undefined,
    };
    if (phase === "merged") recheck(board, 83);
  }
  return board;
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
    if (canRequest(e.phase)) b[n] = { ...e, phase: "recheck" };
    if (id === 90 && e.dependency)
      b[n] = { ...e, dependency: false, running: e.phase === "enabled" };
  }
}
export type Signal =
  | "request"
  | "acknowledge"
  | "enable"
  | "cancel"
  | "pass"
  | "fail"
  | "github"
  | "clear"
  | "move"
  | "lift"
  | "run";
export function change(board: Board, id: number, event: Signal): Board {
  const e = board[id],
    p = e.phase;
  const b = { ...board };
  const next = (phase: Phase, extra: Partial<Entry> = {}) => {
    b[id] = { ...e, phase, ...extra };
  };
  switch (event) {
    case "move":
      if (canRequest(p)) next("changed", { moved: true });
      break;
    case "acknowledge":
    case "request": {
      if (!canRequest(p) || !!e.protected !== (event === "acknowledge")) break;
      const busy = line(board, id).length > 0;
      next(busy ? "queued" : p === "unchecked" ? "checking" : "unknown", {
        by: you,
        running: true,
        position: lastPosition(board, id) + 1,
      });
      break;
    }
    case "enable":
      if (canEnable(p) && !e.protected)
        next("enabled", { auto: true, by: you, running: true });
      break;
    case "cancel":
      if (["checking", "queued", "enabled"].includes(p))
        next(
          p === "enabled" || !proof.some((r) => r.issue === id) || e.moved
            ? "waiting"
            : e.protected
              ? "protected"
              : "unchecked",
          { auto: false, by: undefined, running: false },
        );
      break;
    case "pass":
    case "fail":
      if (p === "checking")
        next(event === "pass" ? "unknown" : "findings", {
          running: event === "pass",
        });
      break;
    case "github":
      if (p === "unknown") {
        next("merged", { running: false });
        recheck(b, id);
      }
      break;
    case "clear":
      if (p === "enabled" && !e.dependency && id !== 46)
        next("queued", {
          position: lastPosition(board, id) + 1,
          running: true,
        });
      break;
    case "lift":
      if (p === "hold") next("waiting");
      break;
    case "run":
      if (active(p) || p === "enabled") next(p, { running: true });
      break;
  }
  if (b[id] === e) return board;
  const first = line(b, id)[0];
  if (first && b[first].phase === "queued")
    b[first] = { ...b[first], phase: "checking", running: true };
  return b;
}
export function automatic(e: Entry) {
  return ["enabled", "queued", "checking"].includes(e.phase);
}
