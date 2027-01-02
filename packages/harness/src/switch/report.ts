// Scope: what `jig upgrade` and `jig rollback` print, for a person or, with
// `--json`, for a program. Both say which set is in force and whether a
// failure came before the switch or after it.
import { printResults } from "../machine-files.ts";
import type { InstallationRecord } from "../record.ts";
import {
  EXIT,
  exitCodeOf,
  guidance,
  type Outcome,
  type Refusal,
} from "../refusal.ts";
import type { Changed } from "./change.ts";

export interface Report {
  readonly action: "upgrade" | "rollback";
  readonly json: boolean;
  /** The set that was in force before, once it is known. */
  readonly before?: InstallationRecord;
}

const released = ({ harness, sequence }: InstallationRecord) => ({
  version: harness.version,
  sequence,
});

/** Prints one JSON document. */
const print = (document: object): void =>
  console.log(JSON.stringify(document, null, 2));

/** What was in force before, as the answer names it. */
const beforeIt = ({ before }: Report) =>
  before === undefined ? null : released(before);

/** Prints why the change was not made or did not hold. */
function reportedFailure(report: Report, refusal: Refusal): number {
  const { code, reason, afterSwitch, waiting = [] } = refusal;
  if (report.json)
    print({
      action: report.action,
      outcome: "failed",
      failed: afterSwitch === undefined ? "before-switch" : "after-switch",
      /** Which of the two sets a start uses now. */
      inForce: afterSwitch === "new-set" ? "new" : "before",
      harness: { before: beforeIt(report) },
      code,
      reason,
      waiting,
    });
  process.stderr.write(guidance(refusal));
  for (const { dispatcher, kind, detail } of waiting)
    process.stderr.write(`jig: waits: ${kind} ${detail} (${dispatcher})\n`);
  return exitCodeOf(code);
}

/** Prints what became of the change, and gives the exit code: 1 when it holds and something beside it failed. */
export function reported(report: Report, outcome: Outcome<Changed>): number {
  if (!outcome.ok) return reportedFailure(report, outcome);
  const { record, jobs, toolUpdates = [] } = outcome.value;
  const was = beforeIt(report);
  const now = released(record);
  if (report.json)
    print({
      action: report.action,
      outcome: "done",
      harness: { before: was, after: now },
      tools: record.tools.map(({ id, pluginRoot, program }) => ({
        id,
        pluginRoot,
        program,
      })),
      jobs,
      toolUpdates,
    });
  else {
    console.log(
      `harness: ${was === null ? "nothing" : `${was.version}, release ${was.sequence}`} -> ${now.version}, release ${now.sequence}`,
    );
    printResults([...jobs, ...toolUpdates]);
  }
  return [...jobs, ...toolUpdates].some((job) => job.outcome === "failed")
    ? EXIT.refused
    : EXIT.done;
}

/** Prints that the release in force stays, and why. */
export function unchanged(
  { action, json, before }: Report,
  why: string,
): number {
  const now = before === undefined ? null : released(before);
  if (json)
    console.log(
      JSON.stringify(
        {
          action,
          outcome: "unchanged",
          reason: why,
          harness: { before: now, after: now },
        },
        null,
        2,
      ),
    );
  else console.log(`jig: nothing to do: ${why}`);
  return EXIT.done;
}
