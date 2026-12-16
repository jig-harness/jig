/**
 * Demonstrations: synthetic outcome-log text for three shapes of review
 * load, read through the same path as a real log. They show how the rule
 * behaves on a queue whose shape is known in advance; they are not
 * observations of real work and say nothing about any line's queue.
 *
 * - `growing`: review needs arrive every three hours and a person clears
 *   one every eight, so the queue grows for the whole window while drives,
 *   a conflict repair (of a pull request that lost its readiness to a
 *   conflict), follow-ups and a delegated merge carry on.
 * - `burst`: six needs arrive within an hour and clear within a few hours,
 *   against a light background: a transient queue an age limit ignores.
 * - `recovery`: seven needs already waiting when the window starts, a
 *   person releasing starts for its first six hours, and a person clearing
 *   one every two hours until the rule resumes.
 *
 * Every scenario's log reaches back before its release logged needs, as a
 * real log that began before need rows did, so its start state is known.
 */
import type { Interval } from "./episodes.ts";
import { isoFromMs, parseMs } from "../../plugin/shared/time.ts";

export const SCENARIOS = ["growing", "burst", "recovery"] as const;
export type ScenarioName = (typeof SCENARIOS)[number];

export interface Scenario {
  name: ScenarioName;
  description: string;
  /** The rows, one JSON line each, as a log's text copy holds them. */
  text: string;
  window: Interval;
  /** Stretches a person released the hold in. */
  releases: Interval[];
}

const REPO = "example/app";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** A release that logs needs; rows before a scenario's need history name none, as rows from before releases were named. */
const RELEASE = "0.400.0";
const BASE = parseMs("2026-01-05T00:00:00Z");

class Log {
  private readonly lines: string[] = [];
  private records = 0;

  private push(row: Record<string, unknown>): void {
    this.lines.push(JSON.stringify(row));
  }

  /** The notify stage's read row, once per tick: before `needsFrom` under a release that logged no needs. */
  heartbeat(fromMs: number, toMs: number, needsFrom: number): this {
    for (let ms = fromMs; ms < toMs; ms += 10 * MINUTE) {
      const at = isoFromMs(ms);
      this.push({
        kind: "event",
        key: `notices_read ${REPO} ${at}`,
        at,
        ...(ms >= needsFrom ? { release: RELEASE } : {}),
        repo: REPO,
        stage: "notify",
        target: "",
        event: "notices_read",
        account: null,
        class: null,
        reason: "read",
        read: true,
      });
    }
    return this;
  }

  need(
    target: string,
    cause: string,
    openMs: number,
    closeMs: number | null,
  ): this {
    const opened = isoFromMs(openMs);
    const id = `${REPO} ${target} ${cause} ${opened}`;
    const base = {
      kind: "event",
      release: RELEASE,
      repo: REPO,
      stage: "line",
      target,
      account: null,
      class: null,
    };
    this.push({
      ...base,
      key: `need-opened ${id}`,
      at: opened,
      event: "need-opened",
      reason: `${cause}: waiting for a person`,
    });
    if (closeMs !== null)
      this.push({
        ...base,
        key: `need-closed ${id}`,
        at: isoFromMs(closeMs),
        event: "need-closed",
        reason: "person: answered",
        durationMs: closeMs - openMs,
      });
    return this;
  }

  run(
    stage: string,
    target: string,
    launchMs: number,
    minutes: number,
    reason = "exit 0 (converged)",
  ): this {
    const record = `record-${++this.records}`;
    this.push({
      kind: "ended",
      key: `ended ${record}`,
      at: isoFromMs(launchMs + minutes * MINUTE),
      release: RELEASE,
      repo: REPO,
      stage,
      target,
      record,
      account: "example-account",
      model: null,
      durationMs: minutes * MINUTE,
      rounds: null,
      class: "converged",
      reason,
    });
    return this;
  }

  delegatedMerge(pr: number, ms: number): this {
    for (const [state, offset] of [
      ["intent", 0],
      ["merged", MINUTE],
    ] as const) {
      const at = isoFromMs(ms + offset);
      this.push({
        kind: "event",
        key: `delegated merge ${state} ${REPO} PR #${pr} ${at}`,
        at,
        release: RELEASE,
        repo: REPO,
        stage: "merge",
        target: `PR #${pr}`,
        event: `delegated merge ${state}`,
        account: "example-app",
        class: state === "merged" ? "merged" : null,
        reason: `delegated merge ${state}`,
      });
    }
    return this;
  }

  text(): string {
    return `${this.lines.join("\n")}\n`;
  }
}

/** New pickups every two hours over `[fromMs, toMs)`, items numbered from `first`. */
function pickups(log: Log, fromMs: number, toMs: number, first: number): void {
  let item = first;
  for (let ms = fromMs; ms < toMs; ms += 2 * HOUR)
    log.run("pickup", `#${item++}`, ms, 45, "result done");
}

/** A drive that ends ready and the follow-up that starts once a person merged it. */
function readyThenMerged(
  log: Log,
  pr: number,
  launchMs: number,
  reason?: string,
): void {
  log
    .run("rearm", `PR #${pr}`, launchMs, 30, reason)
    .run("followup", `PR #${pr}`, launchMs + 3 * HOUR, 20);
}

function growing(): Scenario {
  const window = { fromMs: BASE, toMs: BASE + 6 * DAY };
  const log = new Log().heartbeat(BASE - DAY, window.toMs + HOUR, BASE);
  const arrivals: number[] = [];
  for (let ms = BASE + HOUR; ms < window.toMs; ms += 3 * HOUR)
    arrivals.push(ms);
  arrivals.forEach((openMs, i) => {
    const closeMs = BASE + 8 * HOUR * (i + 1);
    const target = i % 2 === 0 ? `PR #${100 + i}` : `#${500 + i}`;
    log.need(
      target,
      i % 2 === 0 ? "parked" : "pickup-question",
      openMs,
      closeMs < window.toMs ? closeMs : null,
    );
  });
  pickups(log, BASE + 30 * MINUTE, window.toMs, 1);
  for (let day = 0; day < 6; day++)
    readyThenMerged(log, 300 + day, BASE + day * DAY + 5 * HOUR);
  log.run("rearm", "PR #320", BASE + 2 * DAY + 20 * HOUR, 30);
  readyThenMerged(
    log,
    320,
    BASE + 3 * DAY + 2 * HOUR,
    "exit 0 (converged); re-drive of a stale converged pull request: conflicting with its base",
  );
  log
    .run("rearm", "PR #330", BASE + 4 * DAY - HOUR, 30)
    .delegatedMerge(330, BASE + 4 * DAY);
  return {
    name: "growing",
    description:
      "review needs arrive every three hours and a person clears one every eight, so the queue grows all window",
    text: log.text(),
    window,
    releases: [],
  };
}

function burst(): Scenario {
  const window = { fromMs: BASE, toMs: BASE + 4 * DAY };
  const log = new Log().heartbeat(BASE - DAY, window.toMs + HOUR, BASE);
  for (let ms = BASE + 3 * HOUR, i = 0; ms < window.toMs; ms += 12 * HOUR, i++)
    log.need(`#${600 + i}`, "pickup-question", ms, ms + 2 * HOUR);
  const start = BASE + 2 * DAY + 9 * HOUR;
  for (let i = 0; i < 6; i++)
    log.need(
      `PR #${700 + i}`,
      "parked",
      start + i * 10 * MINUTE,
      start + HOUR + (i + 1) * 40 * MINUTE,
    );
  pickups(log, BASE + 30 * MINUTE, window.toMs, 1);
  return {
    name: "burst",
    description:
      "six review needs arrive within an hour and clear within a few hours, against a light background",
    text: log.text(),
    window,
    releases: [],
  };
}

function recovery(): Scenario {
  const window = { fromMs: BASE, toMs: BASE + 2 * DAY };
  const log = new Log().heartbeat(
    BASE - 4 * DAY,
    window.toMs + HOUR,
    BASE - 3 * DAY,
  );
  for (let i = 0; i < 7; i++)
    log.need(
      `PR #${800 + i}`,
      "parked",
      BASE - 3 * DAY + i * HOUR,
      BASE + 2 * HOUR * (i + 1),
    );
  pickups(log, BASE + HOUR, window.toMs, 1);
  readyThenMerged(log, 900, BASE + 4 * HOUR);
  return {
    name: "recovery",
    description:
      "seven review needs already waiting at the start; a person releases starts for six hours and clears one need every two",
    text: log.text(),
    window,
    releases: [{ fromMs: BASE, toMs: BASE + 6 * HOUR }],
  };
}

const BUILDERS: Record<ScenarioName, () => Scenario> = {
  growing,
  burst,
  recovery,
};

/** The named demonstration. */
export function scenario(name: ScenarioName): Scenario {
  return BUILDERS[name]();
}

export function isScenarioName(name: string): name is ScenarioName {
  return (SCENARIOS as readonly string[]).includes(name);
}
