// Scope: the doctor's configuration-fit check on the repository the working
// directory is in, offline. It runs the audit script of a recorded plugin copy
// that has just verified, with this program as Bun and a trusted empty
// startup configuration, so nothing from the repository runs before it.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { bunChildEnv } from "../../../plugin/shared/bun-child.ts";
import { shellQuote } from "../../../plugin/shared/cli.ts";
import { decodeJson, isRecord } from "../../../plugin/shared/guards.ts";
import { run } from "../../../plugin/shared/proc.ts";
import type { DoctorCheck } from "./gc/last-run.ts";

/** The repository the working directory is in, as the skills find it; null outside one. */
function repositoryRoot(
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const explicit = env.JIG_CONSUMER_ROOT?.trim();
  if (explicit) return resolve(explicit);
  for (let current = resolve(cwd); ; current = dirname(current)) {
    if (existsSync(join(current, ".git"))) return current;
    if (dirname(current) === current) return null;
  }
}

/** What the doctor reads of `config-fit.ts --json`'s report. */
interface FitReport {
  file: string;
  configured: boolean;
  findings: { id: string; severity: string; message: string }[];
}

function isFitReport(value: unknown): value is FitReport {
  return (
    isRecord(value) &&
    typeof value.file === "string" &&
    typeof value.configured === "boolean" &&
    Array.isArray(value.findings) &&
    value.findings.every(
      (finding) =>
        isRecord(finding) &&
        typeof finding.id === "string" &&
        typeof finding.severity === "string" &&
        typeof finding.message === "string",
    )
  );
}

const ID = "config-fit";

const failure = (detail: string, fix: string): DoctorCheck => ({
  id: ID,
  status: "fail",
  detail,
  fix,
});

/** The trusted empty startup configuration: the null device, or the verified plugin's own file on Windows. */
const emptyConfig = (pluginRoot: string): string =>
  process.platform === "win32"
    ? join(pluginRoot, "runtime", "bunfig.toml")
    : "/dev/null";

/** The check, from a plugin copy that has just verified; `skip` outside a repository or without one. */
export async function configFitCheck(
  pluginRoot: string | null,
): Promise<DoctorCheck> {
  const root = repositoryRoot();
  if (root === null)
    return { id: ID, status: "skip", detail: "not inside a repository" };
  if (pluginRoot === null)
    return {
      id: ID,
      status: "skip",
      detail: "no recorded plugin verifies, so none is run",
    };
  const script = join(
    pluginRoot,
    "skills",
    "audit",
    "scripts",
    "config-fit.ts",
  );
  const config = `--config=${emptyConfig(pluginRoot)}`;
  // The program behaves as Bun only with this variable.
  const asBun =
    process.platform === "win32"
      ? "with BUN_BE_BUN=1 in the environment:"
      : "BUN_BE_BUN=1";
  const report = [
    asBun,
    shellQuote(process.execPath),
    "--no-env-file",
    shellQuote(config),
    shellQuote(script),
    "--offline",
  ].join(" ");
  const result = await run(
    [process.execPath, "--no-env-file", config, script, "--offline", "--json"],
    { cwd: root, timeoutSec: 120, env: bunChildEnv() },
  );
  const unread = (why: string) => {
    const tail = (result.stderr || result.stdout).trim().slice(-500);
    return failure(
      `the configuration-fit check ${result.timedOut ? "did not finish within 120s" : `exited ${result.code}`}: ${why}${tail === "" ? "" : `; it printed: ${tail}`}`,
      report,
    );
  };
  // The check exits 1 when its report holds configuration errors; the report is then the answer.
  if (
    result.timedOut ||
    result.spawnFailed ||
    (result.code !== 0 && result.code !== 1)
  )
    return unread("the check did not complete");
  let fit: FitReport;
  try {
    fit = decodeJson(
      result.stdout,
      isFitReport,
      "the configuration-fit report",
    );
  } catch (error) {
    return unread((error as Error).message);
  }
  return summarize(fit, root, report);
}

/** The verdict of a decoded report: an error fails, anything else passes with its tally. */
function summarize(fit: FitReport, root: string, report: string): DoctorCheck {
  const count = (severity: string) =>
    fit.findings.filter((finding) => finding.severity === severity);
  const tally = (severity: string) => {
    const n = count(severity).length;
    return `${n} ${severity}${n === 1 ? "" : "s"}`;
  };
  const errors = count("error");
  if (errors.length > 0)
    return failure(
      `${fit.file}: ${errors.map((finding) => `config/${finding.id}: ${finding.message}`).join("; ")}`,
      `edit ${fit.file} as each finding says; the whole report: ${report}`,
    );
  if (!fit.configured)
    return {
      id: ID,
      status: "pass",
      detail: `${root} has no ${fit.file}: the skills run on their defaults, and /jig:audit drafts one`,
    };
  return {
    id: ID,
    status: "pass",
    detail: `${fit.file}: no errors, ${tally("warning")}, ${tally("suggestion")}; offline, so the forge and the tracker are unchecked (/jig:audit reads them)`,
  };
}
