// Standalone recovery-start entrypoint for lost-flush tests. Uses static imports
// and avoids top-level await or node:fs monkey-patching so the test runner can
// compile it into a single minified Bun bytecode bundle once per file while
// still running every recovery start in its own OS process.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createSystemClock } from "../../../packages/hub/src/adapters/system-clock.ts";
import { connectRecovery } from "../../../packages/hub/src/program/recovery.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  rebuildSqliteRecoveryLog,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import {
  noteFile,
  stamp,
} from "../../../packages/hub/src/recovery-log/sqlite-place.ts";
import { databaseOf } from "../../../packages/hub/src/storage/database.ts";
import { FixtureRequestError } from "./fixture.ts";
import {
  createStartHub,
  runStartCommand,
  type StartHubDeps,
} from "./lost-flush-hub.ts";

const deps: StartHubDeps = {
  createSystemClock,
  databaseOf,
  connectRecovery,
  noteFile,
  stamp,
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  rebuildSqliteRecoveryLog,
  FixtureRequestError,
  readFileSync,
  rmSync,
  writeFileSync,
};

async function main() {
  const [command, directory = "", copied] = process.argv.slice(2);
  const logged: unknown[] = [];
  const hub = createStartHub(deps, directory, copied === "copy", (input) =>
    logged.push(input),
  );
  await runStartCommand(hub, command, directory, logged);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
