/**
 * Synthetic outcome-log lines for the study's tests, in the shapes the
 * dispatcher writes them, read back through the study's own reader.
 */
import { isoFromMs, parseMs } from "../../plugin/shared/time.ts";
import { readRows, type TimedRow } from "./rows.ts";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const T0 = parseMs("2026-02-02T00:00:00Z");
export const REPO = "example/app";
/** A release that logs needs. */
export const RELEASE = "0.400.0";

let serial = 0;

interface EventFields {
  at: number;
  event: string;
  repo?: string;
  target?: string;
  stage?: string;
  reason?: string;
  release?: string | null;
  key?: string;
  durationMs?: number;
}

export function event(f: EventFields): string {
  const at = isoFromMs(f.at);
  return JSON.stringify({
    kind: "event",
    key:
      f.key ??
      `${f.event} ${f.repo ?? REPO} ${f.target ?? ""} ${at} ${++serial}`,
    at,
    ...(f.release === null ? {} : { release: f.release ?? RELEASE }),
    repo: f.repo ?? REPO,
    stage: f.stage ?? "notify",
    target: f.target ?? "",
    event: f.event,
    account: null,
    class: null,
    reason: f.reason ?? f.event,
    ...(f.durationMs === undefined ? {} : { durationMs: f.durationMs }),
  });
}

interface EndedFields {
  /** When the run started. */
  launch: number;
  minutes: number | null;
  stage: string;
  target: string;
  repo?: string;
  class?: string;
  reason?: string;
}

export function ended(f: EndedFields): string {
  const durationMs = f.minutes === null ? null : f.minutes * MINUTE;
  const record = `record-${++serial}`;
  return JSON.stringify({
    kind: "ended",
    key: `ended ${record}`,
    at: isoFromMs(f.launch + (durationMs ?? 0)),
    release: RELEASE,
    repo: f.repo ?? REPO,
    stage: f.stage,
    target: f.target,
    record,
    account: "example-account",
    model: null,
    durationMs,
    rounds: null,
    class: f.class ?? "converged",
    reason: f.reason ?? "exit 0 (converged)",
  });
}

/** A need's open row, and its close row when `closeMs` is given, as `need-rows.ts` keys them. */
export function need(
  target: string,
  cause: string,
  openMs: number,
  closeMs: number | null,
  options: { by?: string; repo?: string; openRow?: boolean } = {},
): string[] {
  const repo = options.repo ?? REPO;
  const id = `${repo} ${target} ${cause} ${isoFromMs(openMs)}`;
  const lines: string[] = [];
  if (options.openRow !== false)
    lines.push(
      event({
        at: openMs,
        event: "need-opened",
        repo,
        target,
        stage: "line",
        key: `need-opened ${id}`,
        reason: `${cause}: waiting`,
      }),
    );
  if (closeMs !== null)
    lines.push(
      event({
        at: closeMs,
        event: "need-closed",
        repo,
        target,
        stage: "line",
        key: `need-closed ${id}`,
        reason: `${options.by ?? "person"}: answered`,
        durationMs: closeMs - openMs,
      }),
    );
  return lines;
}

/** The notify stage's read row every ten minutes over `[fromMs, toMs)`. */
export function heartbeat(
  fromMs: number,
  toMs: number,
  release: string | null = RELEASE,
): string[] {
  const lines: string[] = [];
  for (let ms = fromMs; ms < toMs; ms += 10 * MINUTE)
    lines.push(event({ at: ms, event: "notices_read", release }));
  return lines;
}

export function rowsOf(...lines: (string | string[])[]): TimedRow[] {
  return readRows([lines.flat().join("\n")]).rows;
}
