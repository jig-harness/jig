import { basename, dirname } from "node:path";
import { statfsSync } from "node:fs";
import { consumerRoot } from "../../../../plugin/shared/consumer.ts";
import {
  ExitError,
  failureExit,
  USAGE_EXIT,
} from "../../../../plugin/shared/cli.ts";
import { log } from "../../../../plugin/shared/log.ts";
import {
  type Failure,
  failed,
  type Outcome,
} from "../../../../plugin/shared/outcome.ts";
import { run } from "../../../../plugin/shared/proc.ts";
import { main as withResourceLock } from "../../../../plugin/shared/resource-lock.ts";
import { argumentsFor, type GcArguments, RECEIPT_QUERY } from "./command.ts";
import { selfCommand } from "../self.ts";
import { gcConfiguration } from "./config.ts";
import { collectionDeadlineMs } from "./deadline.ts";
import { install } from "./install.ts";
import { verifyFixtureRegistry } from "./kinds/fixture-retirement.ts";
import { collectionPlan } from "./plan.ts";
import { readReceipt, receiptPaths } from "./receipts.ts";
import {
  formatReceipt,
  recordFailedRun,
  runCollection,
  stopped,
} from "./runner.ts";
import type { KindName } from "./types.ts";

export { argumentsFor, type GcArguments };

type Collection = Extract<GcArguments, { action: "collect" }>;

interface Options {
  collect: boolean;
  scheduled: boolean;
  json: boolean;
  repository?: string;
  kind?: KindName;
}
function runOptions(args: Collection): Options {
  return {
    collect: args.mode === "collect",
    scheduled: args.mode === "scheduled",
    json: args.json,
    ...(args.repository === undefined ? {} : { repository: args.repository }),
    ...(args.kind === undefined ? {} : { kind: args.kind }),
  };
}
export function scheduledCollection(
  machine: { collect_day: number; min_free_bytes: number },
  today = Temporal.Now.plainDateISO(),
  freeBytes?: number,
): boolean {
  return (
    today.dayOfWeek % 7 === machine.collect_day ||
    (machine.min_free_bytes > 0 &&
      freeBytes !== undefined &&
      freeBytes < machine.min_free_bytes)
  );
}
/**
 * A run that planned nothing because of `failure`: it collects nothing,
 * writes a receipt naming the failure, and exits as `stopped` says.
 */
function failedRun(options: Options, failure: Failure): number {
  const exit = stopped(failure);
  try {
    recordFailedRun(failure, exit, options);
  } catch (error) {
    // The run's exit is its failure's; a receipt that cannot be written is
    // said beside it.
    log.error(
      `receipt not written: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return exit;
}
async function executeRun(options: Options): Promise<number> {
  const kinds = await collectionPlan(options);
  if (!kinds.ok) return failedRun(options, kinds.failure);
  const { receipt, path } = await runCollection(kinds.value, {
    ...options,
    ...(options.scheduled && (options.kind ?? "scratch") === "scratch"
      ? { verify: verifyFixtureRegistry(options.collect) }
      : {}),
  });
  console.log(
    options.json
      ? JSON.stringify(receipt, null, 2)
      : `${formatReceipt(receipt)}\nReceipt: ${path}`,
  );
  return receipt.exitStatus;
}
/** Prints every receipt's path, that day's, or the run with that id. */
function showReceipts(query: string | undefined): number {
  if (query !== undefined && !RECEIPT_QUERY.test(query))
    throw new ExitError(
      USAGE_EXIT,
      `Expected a date (YYYY-MM-DD) or a run id, but got ${query}.`,
    );
  const paths = receiptPaths();
  if (!query || /^\d{4}-\d{2}-\d{2}$/.test(query)) {
    console.log(
      paths
        .filter((path) => !query || basename(dirname(path)) === query)
        .join("\n"),
    );
    return 0;
  }
  const path = paths.find((path) => basename(path, ".json") === query);
  if (!path) throw new ExitError(USAGE_EXIT, `No receipt ${query}`);
  const receipt = readReceipt(path);
  if (!receipt.ok) return failureExit(receipt.failure);
  console.log(JSON.stringify(receipt.value, null, 2));
  return 0;
}
/** Whether a scheduled run collects today, or why its configuration cannot say; a registry over its limit never stops it, which fails only its scratch kind. */
function applySchedule(options: Options): Failure | null {
  if (!options.scheduled) return null;
  const configuration = gcConfiguration(process.cwd(), null);
  if (!configuration.ok) return configuration.failure;
  const stat = statfsSync(process.env.HOME ?? process.cwd());
  options.collect = scheduledCollection(
    configuration.value.machine,
    Temporal.Now.plainDateISO(),
    stat.bavail * stat.bsize,
  );
  return null;
}
/** The collecting run the heavy-run lock wraps: this one's selection, collecting. */
function collectingArguments(options: Options): string[] {
  return [
    "gc",
    options.scheduled ? "--scheduled" : "--collect",
    ...(options.repository === undefined ? [] : ["--repo", options.repository]),
    ...(options.kind === undefined ? [] : ["--kind", options.kind]),
    ...(options.json ? ["--json"] : []),
  ];
}
async function runUnderHeavyLock(options: Options): Promise<number> {
  // Exclusive: every slot of the lock, so no heavy run holds any while it collects.
  const status = await withResourceLock(
    ["--exclusive", "--", ...selfCommand(collectingArguments(options))],
    {
      ...process.env,
      JIG_GC_HEAVY_LOCK: "held",
      LOCK_TIMEOUT: process.env.LOCK_TIMEOUT ?? "3600",
    },
  );
  if (status !== 3) return status;
  const { receipt, path } = await runCollection(
    [
      {
        name: options.kind ?? "receipts",
        declaration: "machine heavy-run lock",
        inventory: async () =>
          failed(
            "lock-not-held",
            "collection did not acquire the machine heavy-run lock",
          ),
        prove: async () => ({ state: "unverified", reason: "lock not held" }),
        collect: async () => ({ outcome: "refused", reason: "lock not held" }),
        describe: (resource) => resource.id,
        exclusive: (body) => body(),
      },
    ],
    options,
  );
  console.log(
    options.json
      ? JSON.stringify(receipt, null, 2)
      : `${formatReceipt(receipt)}\nReceipt: ${path}`,
  );
  return 1;
}
/** Where a scheduled run's own supervised run is told apart from the job's start. */
const SUPERVISED = "JIG_GC_SUPERVISED";

/**
 * The scheduled run, started as a child of its own under the collection
 * deadline: past it, or when this process is told to stop, the child's
 * process group is ended, and the run fails whatever status it exits with.
 */
async function supervisedScheduledRun(options: Options): Promise<number> {
  const deadlineMs = collectionDeadlineMs();
  const [program, ...rest] = selfCommand(collectingArguments(options));
  const result = await run([program as string, ...rest], {
    timeoutSec: Math.ceil(deadlineMs / 1000),
    stdout: "inherit",
    stderr: "inherit",
    reapGroup: true,
    env: { ...process.env, [SUPERVISED]: "1" },
  });
  if (result.timedOut) {
    log.error(
      `jig gc: ran past ${Math.ceil(deadlineMs / 1000)}s; the run was stopped`,
    );
    return 1;
  }
  return result.code === 0 && result.groupSurvived ? 1 : result.code;
}

/** What `jig gc` needs from the program it runs in. */
interface Host {
  /** The program `install` schedules: the installed harness. */
  installedProgram(): Outcome<string, "not-installed">;
}

function installJob(
  args: Extract<GcArguments, { action: "install" }>,
  host: Host,
): Promise<number> | number {
  const uninstall = args.uninstall !== undefined;
  // Removal withdraws authority, so it needs no installed harness.
  const program = uninstall ? null : host.installedProgram();
  if (program !== null && !program.ok) return failureExit(program.failure);
  return install({
    repository: args.repository ?? consumerRoot(),
    program: program === null ? null : program.value,
    confirm: args.confirm,
    uninstall,
    machine: args.uninstall?.machine ?? false,
  });
}

/** A report or a collection: scheduled runs under their deadline, collecting ones under the heavy-run lock. */
async function collect(options: Options): Promise<number> {
  if (options.scheduled && process.env[SUPERVISED] !== "1")
    return supervisedScheduledRun(options);
  const unscheduled = applySchedule(options);
  if (unscheduled !== null) return failedRun(options, unscheduled);
  if (options.collect && process.env.JIG_GC_HEAVY_LOCK !== "held")
    return runUnderHeavyLock(options);
  return executeRun(options);
}

/** `jig gc`, run in the program `host` describes. */
export async function gcMain(args: GcArguments, host: Host): Promise<number> {
  if (args.action === "receipts") return showReceipts(args.query);
  if (args.action === "install") return installJob(args, host);
  if (args.action === "status" || args.action === "doctor") {
    const { gcDoctor, gcStatus } = await import("./status.ts");
    return args.action === "status" ? gcStatus(args.json) : gcDoctor(args.json);
  }
  return collect(runOptions(args));
}
