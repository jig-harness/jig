/** Commands the launch wrapper can start from an admitted record. */
import { resolve } from "node:path";
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import { driveTs } from "../../skills/drive-pr/scripts/lib/driver/paths.ts";
import { configuredPassArgs } from "../../skills/drive-pr/scripts/lib/pass-args.ts";
import { passCommand } from "../../skills/drive-pr/scripts/lib/pass-command.ts";
import {
  effectivePassAt,
  withHarnessModel,
} from "../../skills/drive-pr/scripts/lib/pass-model.ts";
import { isDrive, isInteractive, type LaunchRecord } from "./launches.ts";
import {
  epicAcceptPassArgv,
  followupPassArgv,
  pickupPassArgv,
  sessionArgv,
  stewardPassArgv,
} from "./session.ts";

const BUNFIG = resolve(import.meta.dir, "../bunfig.toml");

export interface StageCommand {
  argv: string[];
  model?: string | null;
}

/**
 * The drive command a record starts, under the same trusted startup as this
 * wrapper: the documented pass command of the record's vendor, under the
 * pass deadline and the host's opt-in the record was admitted with. A Codex
 * pass carries the extra words the record keeps; with none, `--pass-args ''`
 * keeps `drive.ts` from adding any it reads later.
 */
function driveCommand(record: LaunchRecord, script: string): StageCommand {
  const pr = String(record.pr);
  const deadline = record.passTimeoutSec;
  const settleTree =
    record.redrive?.uncleanTree === true ||
    (record.rearmLabel != null && record.facts.includes(", exit 12,"));
  const words = admissionWords(record);
  const rawPass = passCommand(
    record.vendor,
    pr,
    record.codexBypass === true,
    words,
  );
  const defaultModel = record.provider?.model;
  const command =
    defaultModel === undefined
      ? rawPass
      : withHarnessModel(rawPass, defaultModel);
  const resolved =
    harnessNamed(record.vendor)?.parseProviderModel !== undefined
      ? effectivePassAt(command, undefined, "rearm", record.provider?.provider)
      : { argv: command };
  const pass = resolved.argv;
  const resolvedModel = "model" in resolved ? resolved.model : undefined;
  const pinned = !readsLaunchArgs(record) && words.length === 0;
  if (settleTree)
    pass[pass.length - 1] +=
      "\nThe original tree holds uncommitted work. Inspect it: commit and push edits that belong to this change, or discard edits only when they are known disposable. Stop if ownership is unclear. Settle the existing tree before reporting convergence.";
  return {
    ...resolved,
    ...(resolvedModel === undefined && defaultModel !== undefined
      ? { model: defaultModel }
      : {}),
    argv: [
      process.execPath,
      "--no-env-file",
      `--config=${BUNFIG}`,
      script,
      pr,
      ...(record.action === "takeover" ? ["--take-over"] : []),
      // A re-arm a person asked for (their request label): a drive stopped on
      // its round budget is granted one more instead of stopping on its first
      // check. The steward's and the tick's re-drives never renew it.
      ...(record.rearmLabel != null ? ["--rearm-budget"] : []),
      "--bots-only",
      ...(settleTree ? ["--settle-worktree"] : []),
      ...(record.escalateConflicts === true ? ["--escalate-conflicts"] : []),
      ...(pinned ? ["--pass-args", ""] : []),
      ...(typeof deadline === "number"
        ? ["--pass-timeout", String(deadline)]
        : []),
      "--",
      ...pass,
    ],
  };
}

/** The host's extra pass words the record kept at admission: only a harness that keeps them there carries them, and one that takes none is pinned to none. */
function admissionWords(record: LaunchRecord): readonly string[] {
  return harnessNamed(record.vendor)?.capabilities.hostArgsAt === "admission"
    ? (record.codexPassArgs ?? [])
    : [];
}

/** Whether the record's harness reads the host's extra pass words as the pass starts; one that fixed them at admission pins them. */
function readsLaunchArgs(record: LaunchRecord): boolean {
  const at = harnessNamed(record.vendor)?.capabilities.hostArgsAt;
  return at === undefined || at === "launch";
}

/** The drive script: `drive-pr`'s, unless a test names another. */
function driveScript(): string {
  return process.env.JIG_DISPATCH_DRIVE_SCRIPT || driveTs;
}

/**
 * What a record starts: a drive's pass, a follow-up's or a pickup's pass
 * with the host's `drive.pass_args` (read in the workspace, which is the
 * working directory by now), or an interactive pickup an earlier release
 * recorded. Throws when the pass's permission settings do not read.
 */
export function stageCommand(
  record: LaunchRecord,
  stewardRuntime?: string,
): StageCommand {
  if (isDrive(record)) return driveCommand(record, driveScript());
  if (isInteractive(record)) return { argv: sessionArgv(record) };
  // Only a harness that reads the host's pass args at launch needs this read.
  const words = readsLaunchArgs(record) ? configuredPassArgs().words : [];
  const stage =
    record.action === "epic-accept"
      ? undefined
      : record.action === "steward" || record.action === "followup"
        ? record.action
        : "pickup";
  const argv =
    stage === "steward"
      ? stewardPassArgv(record, words, stewardRuntime)
      : stage === "followup"
        ? followupPassArgv(record, words)
        : stage === undefined
          ? epicAcceptPassArgv(record, words)
          : pickupPassArgv(record, words);
  // Measure the selected model only when a provider context window makes the
  // admission-time model part of this launch's contract. Otherwise preserve
  // the harness command so ordinary subscription passes choose their own
  // default model.
  const provider = record.provider?.provider;
  return record.provider?.contextWindow === undefined &&
    harnessNamed(record.vendor)?.parseProviderModel === undefined
    ? { argv }
    : effectivePassAt(argv, undefined, stage, provider);
}
