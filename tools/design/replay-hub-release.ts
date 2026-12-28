/**
 * Replay the checks an area deletion removes against the captured frozen
 * release, before the deletion drops them (design/hub-parity/README.md
 * § Replays before a deletion).
 *
 *   --run      install the last captured release outside the checkout, run
 *              the release's own checks of every listed area cold and warm,
 *              and write design/hub-parity/replays/<tag>.json
 *   --missing  with --run: keep each passing archived run of the same release
 *              bytes, and run only the areas without one
 *   --check    report each workflow on the deletion list left without a
 *              passing replay or a retirement (the parity check runs this too)
 */
import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { readInventory } from "./hub-parity/baseline.ts";
import { replayProblems } from "./hub-parity/replay.ts";
import { ReplayError, replayRelease } from "./hub-parity/replay-run.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const USAGE =
  "Usage: bun tools/design/replay-hub-release.ts (--run [--missing] [--no-warm] [--timeout-seconds N] | --check) [--repo PATH] [--parity DIR]";
/** How long one area's run may take by default, the host's test-lock wait included. */
const DEFAULT_TIMEOUT_SECONDS = 3600;

function report(problems: string[], started: number): number {
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (problems.length === 0) {
    console.log(
      `hub release replay: every workflow on the deletion list has a passing replay or a retirement (${seconds}s)`,
    );
    return 0;
  }
  console.error(
    [
      ...problems,
      `hub release replay: ${problems.length} problem(s) (${seconds}s)`,
    ].join("\n"),
  );
  return 1;
}

const OPTIONS = {
  run: { type: "boolean" },
  check: { type: "boolean" },
  missing: { type: "boolean" },
  "no-warm": { type: "boolean" },
  "timeout-seconds": { type: "string" },
  repo: { type: "string" },
  parity: { type: "string" },
} as const;

/** The per-area run limit in milliseconds, refused unless a positive whole number of seconds. */
function timeoutMs(value: string | undefined): number {
  const seconds = Number(value ?? DEFAULT_TIMEOUT_SECONDS);
  if (!Number.isInteger(seconds) || seconds <= 0) throw new ReplayError(USAGE);
  return seconds * 1000;
}

async function main(): Promise<number> {
  const started = performance.now();
  const { values } = strictOptions(
    { args: process.argv.slice(2), options: OPTIONS },
    USAGE,
  );
  if (Boolean(values.run) === Boolean(values.check))
    throw new ReplayError(USAGE);
  const parity = resolve(values.parity ?? join(ROOT, "design", "hub-parity"));
  if (values.run)
    await replayRelease(resolve(values.repo ?? ROOT), parity, {
      warm: !values["no-warm"],
      missing: values.missing ?? false,
      timeoutMs: timeoutMs(values["timeout-seconds"]),
      log: (line) => console.log(line),
    });
  return report(replayProblems(parity, readInventory(parity)), started);
}

if (import.meta.main) cli(main);
