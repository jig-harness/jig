/**
 * The sweep count: a launch the sweep started is counted when no tick a
 * wake, a probe or the local loop started read its repository after the
 * change it acts on and before that sweep; the report prints the week's
 * count and the interval it supports, from this host's receipts and launch
 * records.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isoFromMs } from "../../shared/time.ts";
import { type LaunchRecord, writeRecord } from "../lib/launches.ts";
import { existingStateDb } from "../lib/state.ts";
import {
  countSweeps,
  DEFAULT_INTERVAL_MIN,
  LONGER_INTERVAL_MIN,
  type LaunchStart,
  supportedInterval,
  type TickStart,
} from "../lib/sweep-count.ts";
import { newRunId, type TickReceipt, writeReceipt } from "../receipts.ts";
import { sweepsMain } from "../sweeps-command.ts";

const REPO = "/home/me/dev/web";
const OTHER = "/home/me/dev/api";
const MIN = 60_000;
const DAY = 86_400_000;
const NOW = Date.parse("2026-11-30T12:00:00.000Z");
/** The sweep that launches, an hour before now. */
const SWEEP = NOW - 60 * MIN;
const WINDOW = {
  sinceMs: NOW - 7 * DAY,
  untilMs: NOW,
  oldestMs: NOW - 8 * DAY,
};

const tick = (
  startedMs: number,
  startedBy: string | undefined,
  repos = [REPO],
): TickStart => ({ startedMs, startedBy, repos });

function launch(fields: Partial<LaunchStart> = {}): LaunchStart {
  return {
    id: "launch-1",
    action: "pickup",
    target: "#12",
    repo: "example/web",
    repoPath: REPO,
    createdMs: SWEEP + 2_000,
    startedBy: "sweep",
    changedMs: SWEEP - 2 * MIN,
    ...fields,
  };
}

const unwoken = (ticks: TickStart[], launches: LaunchStart[]) =>
  countSweeps(ticks, launches, WINDOW).unwoken.map((l) => l.id);

describe("what a sweep counts", () => {
  it("counts a pickup the sweep started that no wake saw", () => {
    expect(unwoken([tick(SWEEP, "sweep")], [launch()])).toEqual(["launch-1"]);
  });

  it("counts none when a wake had already brought the change", () => {
    const ticks = [tick(SWEEP - MIN, "wake:send"), tick(SWEEP, "sweep")];
    expect(unwoken(ticks, [launch()])).toEqual([]);
    // A probe's tick and the local loop's bring it too.
    expect(
      unwoken(
        [tick(SWEEP - MIN, "probe:forge"), tick(SWEEP, "sweep")],
        [launch()],
      ),
    ).toEqual([]);
    expect(
      unwoken([tick(SWEEP - MIN, "local"), tick(SWEEP, "sweep")], [launch()]),
    ).toEqual([]);
  });

  it("counts it when the wake ran before the change, read another repository, or was a person's command", () => {
    for (const before of [
      tick(SWEEP - 3 * MIN, "wake:send"),
      tick(SWEEP - MIN, "wake:send", [OTHER]),
      tick(SWEEP - MIN, "command"),
    ])
      expect(unwoken([before, tick(SWEEP, "sweep")], [launch()])).toEqual([
        "launch-1",
      ]);
  });

  it("weighs only the sweep's launches, and reads an earlier release's timer as the sweep", () => {
    const ticks = [tick(SWEEP, "timer")];
    const count = countSweeps(
      ticks,
      [
        launch({ id: "by-timer", startedBy: "timer" }),
        launch({ id: "by-wake", startedBy: "wake:send" }),
        launch({ id: "steward", action: "steward" }),
        launch({ id: "unnamed", startedBy: undefined }),
      ],
      WINDOW,
    );
    expect(count.sweepLaunches).toBe(1);
    expect(count.unwoken.map((l) => l.id)).toEqual(["by-timer"]);
    expect(count.ticks).toEqual({ sweep: 1 });
  });

  it("takes the repository's previous sweep for a launch that names no change", () => {
    const drive = launch({ id: "drive", action: "rearm", changedMs: null });
    const previous = tick(SWEEP - 5 * MIN, "sweep");
    expect(
      unwoken(
        [previous, tick(SWEEP - 2 * MIN, "probe:forge"), tick(SWEEP, "sweep")],
        [drive],
      ),
    ).toEqual([]);
    expect(
      unwoken(
        [tick(SWEEP - 6 * MIN, "probe:forge"), previous, tick(SWEEP, "sweep")],
        [drive],
      ),
    ).toEqual(["drive"]);
    // With no earlier sweep to bound it, nothing can say a wake brought it.
    expect(
      unwoken(
        [tick(SWEEP - 2 * MIN, "probe:forge"), tick(SWEEP, "sweep")],
        [drive],
      ),
    ).toEqual(["drive"]);
  });
});

describe("the interval a count supports", () => {
  it("supports the longer interval at or under the threshold, the default above it, and nothing short of the week", () => {
    expect(supportedInterval(7, 7, 7, 7)).toBe(LONGER_INTERVAL_MIN);
    expect(supportedInterval(8, 7, 7, 7)).toBe(DEFAULT_INTERVAL_MIN);
    expect(supportedInterval(0, 6, 7, 7)).toBeNull();
  });
});

describe("jig dispatch sweeps", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
  });

  function receipt(at: number, startedBy: string, repos = [REPO]): void {
    const instant = Temporal.Instant.fromEpochMilliseconds(at);
    const written: TickReceipt = {
      version: 1,
      runId: newRunId(instant),
      startedAt: isoFromMs(at),
      finishedAt: isoFromMs(at + 1_000),
      completed: true,
      apply: true,
      exitStatus: 0,
      startedBy,
      repos: repos.map((path) => ({
        path,
        actions: [],
        records: [],
        unplaced: [],
      })) as unknown as TickReceipt["repos"],
    };
    writeReceipt(written, roots[0]);
  }

  function record(
    id: string,
    item: string,
    at: number,
    changed: number,
    startedBy: string,
  ): void {
    writeRecord(
      {
        version: 1,
        id,
        token: "token",
        action: "pickup",
        repo: "example/web",
        repoPath: REPO,
        pr: null,
        item,
        account: "a",
        vendor: "claude",
        configDir: "/home/me/.claude",
        wallBackoffMs: 3_600_000,
        replaces: null,
        facts: "",
        createdAt: isoFromMs(at),
        changedAt: isoFromMs(changed),
        // An earlier release's record names no starter.
        ...(startedBy === "" ? {} : { startedBy }),
        workspace: null,
        attempts: [],
        agentId: null,
        model: null,
        effort: null,
        released: false,
        command: null,
        marker: null,
      } as LaunchRecord,
      roots[0],
    );
  }

  function report(): string[] {
    const lines: string[] = [];
    expect(
      sweepsMain({ json: false }, roots[0], (line) => lines.push(line), NOW),
    ).toBe(0);
    return lines;
  }

  it("prints the week's count and the interval it supports", () => {
    roots.push(mkdtempSync(join(tmpdir(), "sweep-count-")));
    // A week and a day of sweeps: the receipts cover the window.
    receipt(NOW - 8 * DAY + MIN, "sweep");
    receipt(SWEEP - MIN, "wake:send");
    receipt(SWEEP, "sweep");
    // One pickup a wake had brought, one nothing woke.
    record("brought", "#12", SWEEP + 1_000, SWEEP - 2 * MIN, "sweep");
    // Its item changed after the wake, so only the sweep saw it.
    record("unwoken", "#13", SWEEP + 2_000, SWEEP - 30_000, "sweep");
    const lines = report();
    expect(lines).toContain(
      "  ticks by what started them: sweep 1, wake:send 1",
    );
    expect(lines).toContain(
      "  the sweep started 2 launch(es); nothing had woken 1 of them",
    );
    expect(
      lines.some((line) =>
        line.includes("pickup #13 in example/web (record unwoken)"),
      ),
    ).toBe(true);
    expect(lines.at(-1)).toBe(
      `  supports: a ${LONGER_INTERVAL_MIN}-minute sweep interval (at most 7 launches nothing woke in 7 days)`,
    );
  });

  it("supports the default interval above the threshold, and nothing while the receipts cover less than the week", () => {
    roots.push(mkdtempSync(join(tmpdir(), "sweep-count-")));
    receipt(SWEEP, "sweep");
    for (let n = 0; n < 8; n++)
      record(
        `unwoken-${n}`,
        `#${20 + n}`,
        SWEEP + 1_000 + n,
        SWEEP - 30 * MIN,
        "sweep",
      );
    expect(report().at(-1)).toBe(
      "  supports: nothing yet; the sweep receipts this release writes cover 0 of the 7 days",
    );
    receipt(NOW - 8 * DAY, "sweep");
    const lines = report();
    expect(lines).toContain(
      "  the sweep started 8 launch(es); nothing had woken 8 of them",
    );
    expect(lines.at(-1)).toBe(
      `  supports: the default ${DEFAULT_INTERVAL_MIN}-minute sweep interval (more than 7 launches nothing woke in 7 days)`,
    );
  });

  it("supports nothing on the receipts and records an earlier release wrote, which name the timer or no starter", () => {
    roots.push(mkdtempSync(join(tmpdir(), "sweep-count-")));
    for (let day = 8; day > 0; day--) receipt(NOW - day * DAY + MIN, "timer");
    record("before", "#30", SWEEP + 1_000, SWEEP - 30 * MIN, "");
    receipt(SWEEP, "sweep");
    const lines = report();
    expect(lines).toContain(
      "  the sweep started 0 launch(es); nothing had woken 0 of them",
    );
    expect(lines.at(-1)).toBe(
      "  supports: nothing yet; the sweep receipts this release writes cover 0 of the 7 days",
    );
  });

  it("says the count is incomplete when a receipt or a launch record does not read", () => {
    roots.push(mkdtempSync(join(tmpdir(), "sweep-count-")));
    receipt(NOW - 8 * DAY + MIN, "sweep");
    receipt(SWEEP, "sweep");
    const day = join(
      roots[0] as string,
      "receipts",
      isoFromMs(SWEEP).slice(0, 10),
    );
    writeFileSync(
      join(
        day,
        `${newRunId(Temporal.Instant.fromEpochMilliseconds(SWEEP + MIN))}.json`,
      ),
      "not a receipt",
    );
    record("unreadable", "#40", SWEEP + 1_000, SWEEP - MIN, "sweep");
    existingStateDb(roots[0])
      ?.query("UPDATE launches SET record = 'not json' WHERE id = 'unreadable'")
      .run();
    expect(report()).toContain(
      "  incomplete: 1 receipt(s) and 1 launch record(s) did not read and are left out of the count",
    );
  });
});
