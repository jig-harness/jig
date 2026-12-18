#!/usr/bin/env bun
/**
 * Serves one scenario through the real dashboard server, over a fresh temporary
 * state directory, with the clock held still.
 *
 * Usage:
 *   bun dashboard/serve-fixture.ts --scenario <id> [--port <n>]
 *
 * It prints the page's URL and runs until it is stopped.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli, strictOptions } from "../lib/cli.ts";
import { serveDashboard } from "../plugin/dispatch/dashboard.ts";
import { writeLine } from "../plugin/dispatch/lib/line-store.ts";
import { insertRow } from "../plugin/dispatch/lib/log.ts";
import { writeLocalView } from "../plugin/dispatch/lib/local-view-store.ts";
import { closeStateDb, stateDb } from "../plugin/dispatch/lib/state.ts";
import { ok } from "../plugin/shared/outcome.ts";
import { emptyCapacity } from "./fixture-capacity.ts";
import { fixture, SCENARIOS, type ScenarioId } from "./fixtures.ts";

const USAGE =
  "usage: bun dashboard/serve-fixture.ts --scenario <id> [--port <n>]";

/** The token every fixture server takes. */
export const FIXTURE_TOKEN = "fixture-token";

/** A command line this script does not take. */
class FixtureUsageError extends Error {
  override name = "FixtureUsageError";
}

function isScenario(value: string | undefined): value is ScenarioId {
  return (SCENARIOS as readonly unknown[]).includes(value);
}

async function main(): Promise<number> {
  const { values } = strictOptions(
    {
      options: {
        scenario: { type: "string" },
        port: { type: "string" },
      },
    },
    USAGE,
  );
  if (!isScenario(values.scenario))
    throw new FixtureUsageError(
      `--scenario takes one of ${SCENARIOS.join(", ")}\n${USAGE}`,
    );
  const chosen = fixture(values.scenario);
  const root = mkdtempSync(join(tmpdir(), "dashboard-fixture-"));
  const db = stateDb(root);
  db.transaction(() => {
    for (const row of chosen.rows) insertRow(db, row);
  })();
  if (chosen.line !== null)
    writeLine(chosen.line, JSON.stringify({ runId: chosen.line.runId }), root);
  if (chosen.local !== undefined) writeLocalView(chosen.local, root);
  const fixed = Date.parse(chosen.now);
  const dashboard = serveDashboard({
    listen: { host: "127.0.0.1", port: null },
    port: values.port === undefined ? 0 : Number(values.port),
    root,
    token: FIXTURE_TOKEN,
    now: () => fixed,
    // The scenario's line is recorded, and no worker leases sit beside its
    // temporary root, so a live overlay would replace the slots it pins with
    // zero: the fixture reads the line as a snapshot, with its own capacity.
    readPr: async () => null,
    liveWorkers: false,
    readCapacity: () => ok(chosen.capacity ?? emptyCapacity(chosen.now)),
  });
  // The handler is in place before the address is printed: a reader that
  // stops the server the moment it sees the address must not meet a process
  // that has not yet installed it. The listener stays on for the process's
  // life: a once-listener is removed on the first signal, and Bun then lets the
  // same signal end the process while it cleans up, which reads as exit 143.
  // A parent that ends the process from outside on Windows does not run the
  // signal handlers, so it writes `stop` to its stdin instead, which lets the
  // server close its listener and its temporary state and exit 0 there too.
  const stopped = new Promise<void>((settle) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const)
      process.on(signal, () => settle());
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      if (chunk.includes("stop")) settle();
    });
  });
  console.log(dashboard.url);
  await stopped;
  dashboard.stop();
  closeStateDb(root);
  rmSync(root, { recursive: true, force: true });
  return 0;
}

if (import.meta.main) cli(main);
