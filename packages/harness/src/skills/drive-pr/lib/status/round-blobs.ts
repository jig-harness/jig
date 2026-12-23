/**
 * The git blob id of each anchored file at the head a round was evaluated
 * on, for the structural-churn brake: what tells a file rewritten between
 * rounds from one left alone, and a return to an earlier content.
 *
 * One `git cat-file --batch-check` reads every path from stdin (no argument
 * list to outgrow), bounded by the helper deadline. A path absent at the
 * head is left out, which the brake reads as no evidence either way: a
 * missing blob never shows a rewrite or a return to an earlier content. A
 * head this clone lacks, a failed batch or a malformed answer is `failed:
 * true` instead: the round is recorded without facts, said on stderr with
 * git's exit and its last error line, and with the brake on the counting
 * gate ends `INDETERMINATE` (`recordRoundPaths`, `runChurnBrake`).
 */
import { isObjectId } from "../state/churn-facts.ts";
import { normalizeRoundPaths } from "../state/round-paths.ts";
import { runDriveState } from "../state/client.ts";
import { gitIdentityEnv } from "../../../../../../../plugin/shared/git-env.ts";
import { git } from "../../../../../../../plugin/shared/drive/proc.ts";
import { writeCliStderr } from "../../../../../../../plugin/shared/drive/cli.ts";
import { churnRoundsSetting } from "./churn-brake.ts";
import { roundObservation } from "./round-observation.ts";
import { roundObservationOf, type StatusReport } from "./status-report.ts";

/**
 * The blobs read, and whether the read failed as a whole: a failed batch is
 * not the same answer as paths that are absent at the head.
 */
export interface RoundBlobs {
  blobs: Record<string, string>;
  failed: boolean;
}

const BATCH_ANSWER = /^([0-9a-f]+) (\w+)$/;

function reportUnusable(head: string, why: string): RoundBlobs {
  process.stderr.write(
    `drive-status: git cat-file's answer for ${head} is ${why}; the structural-churn brake has no file contents to judge this round\n`,
  );
  return { blobs: {}, failed: true };
}

/** Parse `<id> <type>` or `<spec> missing` lines after the commit line. */
function parseBlobEntries(
  head: string,
  asked: readonly string[],
  lines: readonly string[],
): { entries: [string, string][] } | { problem: string } {
  // Entries, not assignments: a path named `__proto__` is an own key here.
  const entries: [string, string][] = [];
  for (const [i, path] of asked.entries()) {
    const line = lines[i + 1] ?? "";
    const m = BATCH_ANSWER.exec(line);
    if (m === null) {
      // Only the answer to this very question counts as its absence.
      if (line !== `${head}:${path} missing`) return { problem: "malformed" };
      continue;
    }
    if (!isObjectId(m[1]))
      return { problem: "malformed (an object id of no supported width)" };
    if (m[2] === "blob") entries.push([path, m[1]]);
  }
  return { entries };
}

export async function readRoundBlobs(
  head: string,
  paths: readonly string[],
  timeoutSec: number,
  cwd?: string,
): Promise<RoundBlobs> {
  // One line per path in and out: a path holding a line break would shift
  // every answer after it, and the stored round never records one anyway.
  const asked = paths.filter((p) => !/[\n\r]/.test(p));
  if (head === "" || asked.length === 0) return { blobs: {}, failed: false };
  const r = await git(
    [
      "--no-replace-objects",
      "cat-file",
      "--batch-check=%(objectname) %(objecttype)",
    ],
    {
      // The commit itself first: a commit this clone lacks makes every path
      // read `missing`, which is not a measurement of any path.
      stdin: [`${head}^{commit}\n`, ...asked.map((p) => `${head}:${p}\n`)].join(
        "",
      ),
      stdout: "pipe",
      stderr: "pipe",
      timeoutSec,
      // The repository at `cwd`, whatever GIT_DIR a hook exported.
      env: gitIdentityEnv(),
      ...(cwd === undefined ? {} : { cwd }),
    },
  );
  if (r.code !== 0) {
    const why = r.stderr.trim().split("\n").at(-1) ?? "";
    process.stderr.write(
      `drive-status: git cat-file exited ${r.code} reading this round's file contents at ${head}${why === "" ? "" : ` (${why})`}; the structural-churn brake has no file contents to judge this round\n`,
    );
    return { blobs: {}, failed: true };
  }
  // One answer per question, the commit's first, each either `<id> <type>` or
  // `<spec> missing`; anything else is a truncated or malformed response.
  const lines = r.stdout.endsWith("\n")
    ? r.stdout.slice(0, -1).split("\n")
    : r.stdout.split("\n");
  if (lines.length !== asked.length + 1)
    return reportUnusable(
      head,
      `malformed (${lines.length} lines for ${asked.length + 1} questions)`,
    );
  const commit = BATCH_ANSWER.exec(lines[0] ?? "");
  if (commit?.[2] !== "commit" || !isObjectId(commit[1]))
    return reportUnusable(head, "missing the reviewed commit");
  const parsed = parseBlobEntries(head, asked, lines);
  if ("problem" in parsed) return reportUnusable(head, parsed.problem);
  return { blobs: Object.fromEntries(parsed.entries), failed: false };
}

/**
 * Record this round's finding anchors (and structural-churn facts when the
 * brake is on, the sweep reconciled, and the head was reviewed) into durable
 * state. Returns whether the write landed (`true` when none was owed).
 */
export async function recordRoundPathsFor(params: {
  pr: string;
  noCount: boolean;
  sweepReconciled: boolean;
  report: StatusReport;
  driveStateScript: string;
  helperTimeoutSec: number;
}): Promise<boolean> {
  if (params.noCount) return true;
  const paths = params.report.openThreadPaths;
  if (paths === null) return true;
  const setting = churnRoundsSetting();
  const brakeOn = !setting.ok || setting.value > 0;
  const withFacts =
    brakeOn &&
    params.sweepReconciled &&
    params.report.reviewedSha === params.report.apiHead;
  const read = withFacts
    ? await readRoundBlobs(
        params.report.apiHead,
        normalizeRoundPaths(paths),
        params.helperTimeoutSec,
      )
    : { blobs: {}, failed: false };
  const r = await runDriveState(["record-paths", params.pr, "--stdin-json"], {
    stderr: "inherit",
    timeoutSec: params.helperTimeoutSec,
    scriptPath: params.driveStateScript,
    stdin: JSON.stringify({
      paths,
      blobs: read.blobs,
      evidence: roundObservation(params.report),
      roundEvidence: roundObservationOf(params.report),
      ...(!withFacts || read.failed || params.report.roundSevere === null
        ? {}
        : { severe: params.report.roundSevere }),
    }),
  });
  if (r.code !== 0) {
    writeCliStderr(
      `drive-status: could not record this round's finding anchors for #${params.pr} (record-paths exited ${r.code}) — structuralEscalationDue is reporting the previous round's durable state, not this one, and the structural-churn brake cannot judge this round\n`,
    );
  }
  if (r.code === 0 && read.failed) {
    writeCliStderr(
      `drive-status: the structural-churn brake has no file contents for #${params.pr}'s round, so it cannot judge it\n`,
    );
    return false;
  }
  return r.code === 0;
}
