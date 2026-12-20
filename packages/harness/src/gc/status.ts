/**
 * `jig gc status` and `jig gc doctor`: whether the daily job is installed, its
 * schedule, its last run, and the checks that say why collection would not
 * run. Both read what the scheduler and the machine hold and change nothing.
 */
import { existsSync } from "node:fs";
import { userConfigPath } from "../../../../plugin/shared/config-layers.ts";
import {
  admissionTokenCheck,
  fixtureRegistryCheck,
  stateInodeCheck,
} from "../../../../plugin/shared/fixture-health.ts";
import { gcConfiguration } from "./config.ts";
import { gcJobSpec } from "./job-spec.ts";
import { lastRunCheck } from "./last-run.ts";
import { readReceipt, receiptPaths } from "./receipts.ts";
import { jobPresent, readInstalledJob } from "./scheduler/installed-job.ts";
import {
  formatStatus,
  type LastRun,
  scheduledStatus,
} from "./scheduler/job-status.ts";
import { detectScheduler, snapshotScheduler } from "./scheduler/scheduler.ts";
import type { DoctorCheck } from "./last-run.ts";

/** The daily job at the machine file's hour. */
function job() {
  const configuration = gcConfiguration(process.cwd(), null);
  // The job's names and arguments do not depend on the hour; a machine
  // file that does not read is for install to refuse, not status.
  return configuration.ok
    ? gcJobSpec(configuration.value.machine.hour)
    : gcJobSpec();
}

/** The newest receipt that reads; null when there is none. */
function lastRun(): LastRun | null {
  for (const path of receiptPaths().reverse()) {
    const read = readReceipt(path);
    // A receipt that does not read is no evidence of a run; the one before it may be.
    if (!read.ok) continue;
    const receipt = read.value;
    return {
      runId: receipt.runId,
      startedAt: receipt.startedAt,
      completed: receipt.completed,
      exitStatus: receipt.exitStatus,
      path,
    };
  }
  return null;
}

/** Whether the machine file's collection settings read, as install and the job read them. */
function machineFileCheck(): DoctorCheck {
  const id = "gc:machine-file";
  const path = userConfigPath();
  if (!existsSync(path)) return { id, status: "skip", detail: `no ${path}` };
  const configuration = gcConfiguration(process.cwd(), null);
  if (configuration.ok) return { id, status: "pass", detail: `${path} reads` };
  return {
    id,
    status: "fail",
    detail: configuration.failure.reason,
    fix: `edit ${path}: CONFIGURATION.md's gc section lists its settings`,
  };
}

/** Prints the job's status; fails when the scheduler could not be read. */
export async function gcStatus(json: boolean): Promise<number> {
  const status = await scheduledStatus("gc", job(), lastRun());
  console.log(json ? JSON.stringify([status], null, 2) : formatStatus(status));
  return status.error === undefined ? 0 : 1;
}

/** The program the installed job runs, named in its command; null when none is installed. */
async function jobProgramCheck(): Promise<DoctorCheck> {
  const id = "gc:program";
  const scheduler = detectScheduler();
  if (!scheduler.ok)
    return { id, status: "skip", detail: scheduler.failure.reason };
  const snapshot = await snapshotScheduler(scheduler.value, job());
  if (!snapshot.ok)
    return { id, status: "fail", detail: snapshot.failure.reason };
  const installed = readInstalledJob(snapshot.value);
  if (installed === null)
    return jobPresent(snapshot.value)
      ? {
          id,
          status: "fail",
          detail: "cannot read the installed job",
          fix: "jig gc install --yes",
        }
      : { id, status: "skip", detail: "no job installed" };
  const [program] = installed.command;
  return program !== undefined && existsSync(program)
    ? { id, status: "pass", detail: program }
    : {
        id,
        status: "fail",
        detail: `the job runs ${program ?? "nothing"}, which does not exist`,
        fix: "jig gc install --yes",
      };
}

/** Prints the checks; fails when any check fails. */
export async function gcDoctor(json: boolean): Promise<number> {
  const status = await scheduledStatus("gc", job(), lastRun());
  const checks = [
    machineFileCheck(),
    fixtureRegistryCheck(),
    stateInodeCheck(),
    admissionTokenCheck(),
    await jobProgramCheck(),
    lastRunCheck("gc", status.lastRun),
  ];
  const failed = checks.filter((check) => check.status === "fail");
  if (json)
    console.log(JSON.stringify({ ok: failed.length === 0, checks }, null, 2));
  else {
    for (const check of checks)
      console.log(
        `${{ pass: "pass", fail: "FAIL", skip: "skip", warn: "WARN" }[check.status]}  ${check.id}: ${check.detail}${check.fix === undefined ? "" : `\n      fix: ${check.fix}`}`,
      );
    console.log(
      failed.length === 0
        ? "Every check passes."
        : `Failing: ${failed.map((check) => check.id).join(", ")}.`,
    );
  }
  return failed.length === 0 ? 0 : 1;
}
