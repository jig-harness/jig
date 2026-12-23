#!/usr/bin/env bun
/**
 * `/jig:plan-epic sweep`. Reads every open epic of the tracker's scope
 * (`listOpenEpics`), snapshots them all (`fetchSnapshots`, many epics per
 * request where the tracker allows it), lints each one, and
 * prints a ranked dry-run table of plan health: no plan, a stale stamp, lint
 * findings by severity. No writes: this only ranks.
 *
 *   sweep [--maxPlanAgeDays N] [--format json]
 *
 * Exit codes: 0 ok · 1 error · 2 usage · 5 to 12 a tracker failure class
 * (`lib/exits.ts`).
 */

import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { parseArgs } from "node:util";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import { EXIT, UsageError } from "./lib/exits.ts";
import { runCli } from "./lib/failure.ts";
import { computeEpicHealth, formatSweepTable, rankEpics } from "./lib/sweep.ts";
import { defaultRuntime, type Runtime } from "./lib/runtime.ts";
import { fetchSnapshots } from "./lib/sweep-read.ts";
import { listOpenEpics, ShapeError } from "./lib/tracker-read.ts";

/** Bounds every read of the epics together, not one request. */
const SWEEP_FETCH_DEADLINE_MS = 15 * 60_000;

export async function main(
  argv: string[],
  out: (line: string) => void = console.log,
  runtime: Runtime = defaultRuntime(),
): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    strict: true,
    options: {
      format: { type: "string" },
      maxPlanAgeDays: { type: "string" },
    },
  });
  // Validate the invocation itself before touching the tracker, so a bad
  // flag is reported for what it is even where no tracker is configured.
  const maxAge =
    values.maxPlanAgeDays === undefined
      ? undefined
      : Number(values.maxPlanAgeDays);
  if (maxAge !== undefined && (!Number.isFinite(maxAge) || maxAge < 0))
    throw new UsageError("--maxPlanAgeDays must be a non-negative number");
  if (values.format !== undefined && values.format !== "json")
    throw new UsageError(`--format must be "json" (got "${values.format}")`);
  const json = values.format === "json";
  const tracker = runtime.tracker();
  const ctx = runtime.readContext(tracker);
  const age = maxAge ?? runtime.settings().maxPlanAgeDays;
  const nowMs = runtime.nowMs();

  const epics = await listOpenEpics(tracker, ctx.settings, ctx.epicTypes);
  // Each request has its own deadline; this one stops the sweep from
  // starting another read once their sum has gone on too long, and the
  // batched reads are given it so no page of theirs starts past it either.
  const deadline = currentMs() + SWEEP_FETCH_DEADLINE_MS;
  const bound = {
    deadline,
    tick: (): void => {
      if (currentMs() > deadline)
        throw new ShapeError(
          `sweep: reading ${epics.length} epic(s) took longer than ${SWEEP_FETCH_DEADLINE_MS / 1000}s; refusing to keep reading an unbounded sequence`,
        );
    },
  };
  const settings = runtime.settings();
  const healths = (
    await fetchSnapshots(tracker, epics, { ...ctx, nowMs }, bound)
  ).map((snap) =>
    computeEpicHealth(snap, {
      nowMs,
      maxAgeDays: age,
      scope: settings.scope,
      sizeBudget: settings.sizeBudget,
      sizeRanges: settings.sizeRanges,
    }),
  );
  const ranked = rankEpics(healths);
  out(json ? formatJson(ranked) : formatSweepTable(ranked));
  return EXIT.ok;
}

if (import.meta.main) runCli(main);
