/**
 * What `jig status` and `jig doctor` read of the daily job: whether it is
 * installed, its schedule, its last run, and the checks that say why
 * collection would not run. Both read what the scheduler and the machine hold
 * and change nothing.
 */
import { existsSync } from "node:fs";
import { userConfigPath } from "../../../../plugin/shared/config-layers.ts";
import {
  admissionTokenCheck,
  fixtureRegistryCheck,
  stateInodeCheck,
} from "../../../../plugin/shared/fixture-health.ts";
import { jigHome } from "../record.ts";
import { gcConfiguration } from "./config.ts";
import { gcJobSpec } from "./job-spec.ts";
import { lastRunCheck } from "./last-run.ts";
import { readReceipt, receiptPaths } from "./receipts.ts";
import { jobPresent, readInstalledJob } from "./scheduler/installed-job.ts";
import {
  type ComponentStatus,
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

/** The job's status: whether the scheduler holds it, its schedule and its last run. */
export function gcStatus(): Promise<ComponentStatus> {
  return scheduledStatus("gc", job(), lastRun());
}

/** Whether the installed job's program exists and, for this Jig home's job, is the installed harness. */
async function jobProgramCheck(harness?: string): Promise<DoctorCheck> {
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
  if (
    harness !== undefined &&
    program !== harness &&
    jigHome(installed.env.JIG_HOME) === jigHome(process.env.JIG_HOME)
  )
    return {
      id,
      status: "fail",
      detail: `the job runs ${program ?? "nothing"}, not the installed harness ${harness}`,
      fix: `${harness} gc install --yes`,
    };
  return program !== undefined && existsSync(program)
    ? { id, status: "pass", detail: program }
    : {
        id,
        status: "fail",
        detail: `the job runs ${program ?? "nothing"}, which does not exist`,
        fix: "jig gc install --yes",
      };
}

/** The checks that say why collection would not run, given the job's status and the installed harness, when it verifies. */
export async function gcChecks(
  status: ComponentStatus,
  harness?: string,
): Promise<DoctorCheck[]> {
  return [
    machineFileCheck(),
    fixtureRegistryCheck(),
    stateInodeCheck(),
    admissionTokenCheck(),
    await jobProgramCheck(harness),
    lastRunCheck("gc", status.lastRun),
  ];
}
