// Scope: whether the managed loop of a test ran its agent for real: under the
// installed harness, inside an isolation that was checked at that launch. The
// launch record alone cannot tell, because it names the isolation by the
// model. So this also reads what the check inside each isolation said.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import type { InstallationRecord } from "../../packages/harness/src/record.ts";
import { VERIFIED } from "../../packages/harness/src/isolation-check.ts";

interface LaunchEvidence {
  /** The dispatcher's journal of effects. */
  readonly journal: string;
  /** What the dispatcher and the harnesses it started wrote to standard error. */
  readonly stderr: string;
  /** The program that the dispatcher starts as its harness. */
  readonly program: string;
  readonly installed: InstallationRecord["harness"];
}

/** Each launch that was handed over. The running dispatcher keeps its journal
 * locked, so this reads a copy. */
function launchesIn(journal: string) {
  const copy = `${journal}.read`;
  for (const part of ["", "-wal"])
    if (existsSync(journal + part)) copyFileSync(journal + part, copy + part);
  using db = new Database(copy);
  return db
    .query<
      {
        work: string;
        attempt: number;
        started: string | null;
        isolated: number | null;
        unit: string | null;
      },
      []
    >(
      `SELECT work_id AS work,attempt,started,
        place->>'isolated' AS isolated,place->>'unit' AS unit
        FROM effect_try WHERE slot='launch' AND place IS NOT NULL ORDER BY try_id`,
    )
    .all();
}

/** Why this is no real managed launch, or undefined when it was one. What the
 * check inside an isolation says names no attempt, so this judges one launch. */
export function managedLaunchProblem({
  journal,
  stderr,
  program,
  installed,
}: LaunchEvidence): string | undefined {
  const digest = createHash("sha256")
    .update(readFileSync(program))
    .digest("hex");
  if (`sha256:${digest}` !== installed.digest)
    return `${program} is not the installed harness`;
  const [launch, ...more] = launchesIn(journal);
  if (!launch) return "no launch is on record";
  if (more.length > 0) return "more than one launch is on record";
  const { work, attempt, started, isolated, unit } = launch;
  if (started === null) return `attempt ${attempt} of ${work} never started`;
  if (isolated !== 1 || unit === null)
    return `attempt ${attempt} of ${work} did not start isolated in the unit`;
  const verified = stderr
    .split("\n")
    .filter((line) => line === `jig: ${VERIFIED}`).length;
  return verified === 1
    ? undefined
    : `one launch, and ${verified} isolations were verified`;
}
