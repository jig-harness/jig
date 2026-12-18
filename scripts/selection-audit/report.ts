// Scope: Markdown report formatting for the selection audit's job summary and
// tracking issue body/comments. Uses safe backtick fencing and line/body caps
// so arbitrary test names cannot break Markdown or exceed GitHub's size limit.
import { keyId } from "../../tools/packages/select.ts";
import { capLines, cell, code, cutBody, LIST_LIMIT } from "../report-format.ts";
import type {
  AuditComparison,
  CommitSelection,
  ComputedSelection,
} from "./compare.ts";
import type { PackageTaskFailure, TestFailure } from "./records.ts";
import type { ReplayEntry, WeeklyReplayResult } from "./replay.ts";

export { LIST_LIMIT };

function describeAreas(areas: readonly string[]): string {
  if (!areas.length) return "none";
  if (areas.length <= 8) return areas.join(", ");
  return `${areas.slice(0, 6).join(", ")} (+${areas.length - 6} more)`;
}

function describeScope(selection: ComputedSelection): string {
  const hasNarrowed =
    selection.testDirs.length > 0 ||
    selection.testFiles.length > 0 ||
    selection.selectedSeparateSuiteDirs.length > 0;
  const testPart = selection.wholeTestSuite
    ? "whole test suite"
    : hasNarrowed
      ? `${selection.testDirs.length} dir(s), ${selection.testFiles.length} file(s), ${selection.selectedSeparateSuiteDirs.length} separate suite(s)`
      : "no tests";
  const pkgPart = selection.allPackages
    ? "all packages"
    : selection.packages.length
      ? `${selection.packages.length} package(s) (${selection.packageTasks.length} task(s))`
      : "no packages";
  return `${testPart}; ${pkgPart}`;
}

function formatTestLine(t: TestFailure & { commit?: string }): string {
  const where = t.job ? ` (${t.job})` : "";
  const rev = t.commit ? ` at ${code(t.commit.slice(0, 12))}` : "";
  return `- ${code(t.file)}: ${code(t.name)}${where}${rev}`;
}

function formatPackageLine(
  p: PackageTaskFailure & { commit?: string },
): string {
  const rev = p.commit ? ` at ${code(p.commit.slice(0, 12))}` : "";
  return `- ${code(keyId(p))} [${p.rule}]: ${code(p.problem)}${rev}`;
}

function formatCommitTable(commits: readonly CommitSelection[]): string[] {
  if (!commits.length) return [];
  return [
    "",
    "| Commit | Subject | Changed | Areas | Narrowed selection |",
    "| --- | --- | --- | --- | --- |",
    ...commits.map(
      (c) =>
        `| ${code(c.sha.slice(0, 12))} | ${cell(c.subject)} | ${c.selection.changedFiles.length} | ${cell(describeAreas(c.selection.areas))} | ${cell(describeScope(c.selection))} |`,
    ),
  ];
}

function formatReplayRow(entry: ReplayEntry): string {
  const statusLabel = `${entry.fullRun.status}${entry.fullRun.noArtifacts ? " (no failure records)" : ""}`;
  const runCell = entry.fullRun.runUrl
    ? `[${statusLabel}](${entry.fullRun.runUrl})`
    : statusLabel;
  const misses =
    (entry.comparison?.missedTests.length ?? 0) +
    (entry.comparison?.missedPackages.length ?? 0);
  return `| ${code(entry.candidate.sha.slice(0, 12))} | ${cell(entry.candidate.subject)} | ${cell(describeScope(entry.selection))} | ${runCell} | ${misses} |`;
}

function formatReplaySection(replay: WeeklyReplayResult): string[] {
  const out: string[] = [
    "",
    `### Weekly replay (${replay.entries.length} recent merged pull request(s))`,
    "",
  ];
  if (!replay.entries.length) {
    out.push("No eligible merged commits found in history.");
  } else {
    out.push(
      "| Commit | Subject | Selection | Full run | Misses |",
      "| --- | --- | --- | --- | --- |",
      ...replay.entries.map(formatReplayRow),
    );
  }
  if (replay.missedTests.length) {
    out.push(
      "",
      "#### Weekly replay missed test failures",
      "",
      ...capLines(replay.missedTests.map(formatTestLine)),
    );
  }
  if (replay.missedPackages.length) {
    out.push(
      "",
      "#### Weekly replay missed package task failures",
      "",
      ...capLines(replay.missedPackages.map(formatPackageLine)),
    );
  }
  if (replay.unverified.length) {
    out.push(
      "",
      "#### Weekly replay could not be verified",
      "",
      ...capLines(
        replay.unverified.map(
          (u) => `- ${code(u.candidate.sha.slice(0, 12))}: ${cell(u.reason)}`,
        ),
      ),
    );
  }
  return out;
}

function formatMissSections(comparison: AuditComparison): string[] {
  const out: string[] = [];
  if (comparison.missedTests.length) {
    out.push(
      "",
      "### Missed test failures",
      "",
      ...capLines(comparison.missedTests.map(formatTestLine)),
    );
  }
  if (comparison.missedPackages.length) {
    out.push(
      "",
      "### Missed package task failures",
      "",
      ...capLines(comparison.missedPackages.map(formatPackageLine)),
    );
  }
  return out;
}

export interface AuditReportInput {
  mode: "main" | "nightly";
  runUrl?: string;
  sha: string;
  elapsedMs: number;
  commits: readonly CommitSelection[];
  comparison: AuditComparison;
  unreadable: readonly string[];
  /** Evidence gaps (failed producers with no records, failed download, incomplete window, ...). */
  incomplete?: readonly string[];
  weeklyReplay?: WeeklyReplayResult;
}

export interface AuditReport {
  hasMiss: boolean;
  unverified: boolean;
  text: string;
}

/** Build the Markdown report for `$GITHUB_STEP_SUMMARY` and the tracking issue. */
export function buildAuditReport(input: AuditReportInput): AuditReport {
  const hasMiss =
    input.comparison.hasMiss || input.weeklyReplay?.hasMiss === true;
  const runLabel = input.mode === "main" ? "main run" : "nightly run";
  const runRef = input.runUrl ? `[${runLabel}](${input.runUrl})` : runLabel;
  const totalObserved =
    input.comparison.coveredTests.length +
    input.comparison.missedTests.length +
    input.comparison.coveredPackages.length +
    input.comparison.missedPackages.length;
  const incomplete = input.incomplete ?? [];
  const unverified =
    incomplete.length > 0 ||
    input.unreadable.length > 0 ||
    (input.weeklyReplay?.unverified.length ?? 0) > 0;
  const headline = hasMiss
    ? "**SELECTION MISS DETECTED**"
    : unverified
      ? "**UNVERIFIED** (the full-run evidence is incomplete)"
      : "no selection miss";

  const out: string[] = [
    `## Selection audit (${input.mode}): ${headline}`,
    "",
    ...(hasMiss ? ["**Priority:** High", ""] : []),
    `Checked ${runRef} at ${code(input.sha.slice(0, 12))} in ${Math.round(input.elapsedMs)} ms.`,
    ...formatCommitTable(input.commits),
    "",
    `Observed ${totalObserved} full-run failure(s): ${input.comparison.coveredTests.length} test(s) and ${input.comparison.coveredPackages.length} package task(s) inside selection; ${input.comparison.missedTests.length} test(s) and ${input.comparison.missedPackages.length} package task(s) outside selection.`,
    ...(incomplete.length
      ? [
          "",
          "The full-run evidence is incomplete, so the audit cannot tell whether narrowed selection missed a failure:",
          "",
          ...capLines(incomplete.map((gap) => `- ${cell(gap)}`)),
        ]
      : []),
    ...formatMissSections(input.comparison),
    ...(input.weeklyReplay ? formatReplaySection(input.weeklyReplay) : []),
    ...(input.unreadable.length
      ? [
          "",
          `Unreadable failure record file(s): ${input.unreadable.join(", ")}.`,
        ]
      : []),
  ];

  return {
    hasMiss,
    unverified,
    text: cutBody(
      out.join("\n"),
      "(cut short; see the workflow run log for the rest)",
    ),
  };
}
