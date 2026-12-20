/**
 * Runs the launcher's copy lookup and `checkCopy`, the check `jig upgrade
 * --scheduled` makes of the copy it installs, the way a job would meet it: a
 * refused copy is named on standard error and in `refusal.json` beside
 * the `--config` file it runs with, and a released one clears that record and runs. Tests start it with
 * the launcher's arguments (`--claude=<program> -- <job>`).
 */
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  checkCopy,
  installedCopy,
  parseLauncherArguments,
} from "../../launcher.ts";

const { programs, rest } = parseLauncherArguments(process.argv.slice(2));
const config = process.execArgv
  .find((arg) => arg.startsWith("--config="))
  ?.slice("--config=".length);
const record = join(dirname(config ?? import.meta.path), "refusal.json");
const copy = await installedCopy(programs).catch((error: Error) => {
  console.error(`jig launcher: ${error.message}`);
  return process.exit(1);
});
const refusal = await checkCopy(copy);
if (refusal !== null) {
  console.error(`jig launcher: refused ${refusal.code}: ${refusal.reason}`);
  writeFileSync(
    record,
    `${JSON.stringify({ ...refusal, copy: dirname(copy.entry), job: rest, at: Temporal.Now.instant().toString({ fractionalSecondDigits: 3 }) })}\n`,
  );
  process.exit(1);
}
rmSync(record, { force: true });
const run = spawnSync(
  process.execPath,
  [
    "--no-env-file",
    `--config=${join(dirname(copy.entry), "runtime", "bunfig.toml")}`,
    copy.entry,
    ...rest,
  ],
  { stdio: "inherit" },
);
process.exit(run.status ?? 1);
