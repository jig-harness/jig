#!/usr/bin/env bun
/**
 * Whether a skill hands its read-only passes to a `jig worker`, and how it
 * reads what a worker run left.
 *
 * A host binds worker roles to accounts in its machine file; a skill names a
 * role and asks `jig worker check` whether the host admits it now. Admission
 * is the host's explicit choice of where that role's passes run, so a pass
 * goes to an admitted worker whatever model the skill resolved for its own
 * subagents: a routing tier (`standard`) or a native model name never
 * string-matches another provider's model, and a host that configured the
 * role meant it to take those passes. The exception is a role in
 * `MODEL_BOUND_ROLES`: a high-risk review runs on the model it resolved, so
 * its worker takes the passes only when its model is that one.
 *
 * `settle` reads a `jig worker run` manifest into the briefs whose answers
 * the skill reads and the briefs it runs the native way instead, and stops
 * the skill's use of every answer when the run changed the tree under it.
 * A run leases from every account the role admits while the check reports
 * one of them, so the manifest's own per-brief model is what decides a
 * model-bound role's answer: a brief that ran on another model is never
 * read, whatever the check said before the run.
 * Both decisions are values: nothing here stops the skill, which always has
 * its native way left.
 *
 * Usage:
 *   worker-delegation.ts admit --role <role> --dir <root> [--model <resolved>] [--briefs <n>]
 *                        ask `jig worker check` and print the admission
 *   worker-delegation.ts settle --role <role> [--model <resolved>] --manifest <file> --exit <code> --brief <path> [--brief <path>]...
 *                        print which answers to read and which briefs to run natively
 *
 * Exit codes: 0 printed, 2 usage.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fail, runMain, USAGE_EXIT } from "./cli.ts";
import { isRecord } from "./guards.ts";
import { formatJson } from "./json-out.ts";
import { attempt } from "./outcome.ts";
import { run } from "./proc.ts";

/** Roles whose passes run on a worker only when its model is the one the caller resolved. */
const MODEL_BOUND_ROLES: ReadonlySet<string> = new Set(["review-high-risk"]);

/** A worker's timeout when the check prints none: `jig worker`'s own default. */
export const DEFAULT_WORKER_TIMEOUT_MS = 240_000;

/** Headroom the caller's shell timeout keeps above the worker's own. */
export const SHELL_HEADROOM_MS = 60_000;

/** How long the admission check itself may take. */
const CHECK_TIMEOUT_SEC = 60;

export type AdmissionCode =
  | "admitted"
  | "model-mismatch"
  | "refused"
  | "check-failed";

export interface Admission {
  /** `true` when the passes go to the worker; otherwise they run the native way. */
  use: boolean;
  /**
   * Whether the caller may retry `jig worker` after this decision. Always
   * `false`: an admitted decision still takes its first `jig worker run`;
   * after a refusal, error or failed run, never attempt `jig worker` again —
   * run the passes the native way instead.
   */
  retry: boolean;
  role: string;
  code: AdmissionCode;
  /** Why, in words the skill repeats in its summary. */
  reason: string;
  /** The check's `reason_code` on a refusal. */
  reason_code: string | null;
  account: string | null;
  /** The worker role's model (`null`: its account's default). */
  model: string | null;
  /** The model the caller resolved for its own subagents. */
  resolved_model: string | null;
  timeout_ms: number | null;
  available_slots: number;
  /** The shell timeout for one `jig worker run` of the briefs: every wave, plus headroom. */
  shell_timeout_ms: number | null;
}

export interface CheckRun {
  exit: number;
  stdout: string;
  stderr: string;
}

interface CheckFields {
  available: boolean;
  account: string | null;
  model: string | null;
  timeout_ms: number | null;
  available_slots: number;
  reason_code: string | null;
  reason: string | null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** The fields of `jig worker check --json` this module reads, or `null` when it printed none. */
function checkFields(stdout: string): CheckFields | null {
  const parsed = attempt("unparsable", "check output", () =>
    JSON.parse(stdout),
  );
  if (!parsed.ok || !isRecord(parsed.value)) return null;
  const value = parsed.value;
  if (typeof value["available"] !== "boolean") return null;
  return {
    available: value["available"],
    account: stringOrNull(value["account"]),
    model: stringOrNull(value["model"]),
    timeout_ms: numberOrNull(value["timeout_ms"]),
    available_slots: numberOrNull(value["available_slots"]) ?? 0,
    reason_code: stringOrNull(value["reason_code"]),
    reason: stringOrNull(value["reason"]),
  };
}

function lastLine(text: string): string {
  const lines = text.trim().split("\n");
  return (lines[lines.length - 1] ?? "").trim();
}

/** The shell timeout one run of `briefs` briefs needs over `slots` free slots. */
export function shellTimeoutMs(
  briefs: number,
  slots: number,
  timeoutMs: number | null,
): number {
  const waves = Math.ceil(Math.max(briefs, 1) / Math.max(slots, 1));
  return waves * (timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS) + SHELL_HEADROOM_MS;
}

/** Whether a run of `role` on `workerModel` may take passes the caller resolved `resolved` for. */
function modelFits(
  role: string | null,
  workerModel: string | null,
  resolved: string | null,
): boolean {
  if (role === null || !MODEL_BOUND_ROLES.has(role)) return true;
  return workerModel === resolved;
}

const NO_FIELDS: CheckFields = {
  available: false,
  account: null,
  model: null,
  timeout_ms: null,
  available_slots: 0,
  reason_code: null,
  reason: null,
};

/** Appended to every non-admission reason, so no caller loops on `jig worker`. */
const NO_RETRY_REASON =
  "do not retry jig worker in a loop: run the briefs the native way now";

/** Why the check admitted nothing, or `null` when it admitted the role. */
function notAdmitted(
  role: string,
  check: CheckRun,
  fields: CheckFields | null,
): { code: AdmissionCode; reason: string } | null {
  const read = fields ?? NO_FIELDS;
  if (check.exit === 3) {
    const code = read.reason_code ?? "refused";
    const why = read.reason ?? "unavailable";
    if (code === "capacity-exhausted")
      return {
        code: "refused",
        reason: `worker role ${role} refused (${code}): ${why}; capacity exhaustion does not clear by retrying in a loop: do not retry jig worker, fall back immediately to native execution and run the briefs the native way now`,
      };
    return {
      code: "refused",
      reason: `worker role ${role} refused (${code}): ${why}; ${NO_RETRY_REASON}`,
    };
  }
  if (check.exit === 0 && read.available) return null;
  const detail =
    lastLine(check.stderr) ||
    (fields === null ? "printed no admission" : "not available");
  return {
    code: "check-failed",
    reason: `jig worker check for role ${role} exited ${check.exit}: ${detail}; ${NO_RETRY_REASON}`,
  };
}

function modelName(model: string | null, fallback: string): string {
  return model ?? fallback;
}

/**
 * Decide from a finished `jig worker check --json` whether `role`'s passes
 * go to the worker. `resolved` is the model the caller resolved for its own
 * subagents (`null` when none); `briefs` sizes the shell timeout.
 */
export function admission(
  role: string,
  check: CheckRun,
  resolved: string | null,
  briefs = 1,
): Admission {
  const fields = checkFields(check.stdout);
  const read = fields ?? NO_FIELDS;
  const base: Admission = {
    use: false,
    retry: false,
    role,
    code: "check-failed",
    reason: "",
    reason_code: read.reason_code,
    account: read.account,
    model: read.model,
    resolved_model: resolved,
    timeout_ms: read.timeout_ms,
    available_slots: read.available_slots,
    shell_timeout_ms: null,
  };
  const refused = notAdmitted(role, check, fields);
  if (refused !== null) return { ...base, ...refused };
  const workerModel = modelName(read.model, "its account's default model");
  if (!modelFits(role, read.model, resolved))
    return {
      ...base,
      code: "model-mismatch",
      reason: `worker role ${role} runs ${workerModel}, not the resolved ${modelName(resolved, "default model")}; ${NO_RETRY_REASON}`,
    };
  const standIn =
    resolved !== null && read.model !== resolved
      ? ` in place of the resolved ${resolved}`
      : "";
  return {
    ...base,
    use: true,
    code: "admitted",
    reason: `worker role ${role} admitted on ${modelName(read.account, "its account")} (${workerModel}${standIn})`,
    shell_timeout_ms: shellTimeoutMs(
      briefs,
      read.available_slots,
      read.timeout_ms,
    ),
  };
}

export type SettleOutcome = "answers" | "partial" | "native" | "abort";

export interface SettledBrief {
  brief_path: string;
  status: string;
  outbox_md: string | null;
  /** A `blocked` brief's question, to add to its brief when it runs natively. */
  question: string | null;
}

export interface Settlement {
  /**
   * `answers`: read every answer; `partial`: read `answers`, run `native`;
   * `native`: run every brief the native way; `abort`: the run changed the
   * tree, so discard every answer, stop and report it.
   */
  outcome: SettleOutcome;
  /**
   * Whether the caller may retry `jig worker` after this settlement. Always
   * `false`: a refusal or failed run is never retried with `jig worker`;
   * `answers` needs no retry, and `native`, `partial` and `abort` fall back
   * or stop instead.
   */
  retry: boolean;
  reason: string;
  answers: SettledBrief[];
  native: SettledBrief[];
}

interface ManifestBrief {
  brief_path: string;
  status: string;
  outbox_md: string | null;
  question: string | null;
  /** Why a `refused` or `failed` brief did not answer, e.g. capacity exhaustion. */
  error: string | null;
  /** The model the brief itself ran on (`null`: its account's default). */
  model: string | null;
}

interface ManifestRefusal {
  code: string;
  reason: string;
}

interface ManifestFields {
  tree_clean: boolean | null;
  refusal: ManifestRefusal | null;
  briefs: ManifestBrief[];
}

function refusalField(value: unknown): ManifestRefusal | null {
  if (!isRecord(value)) return null;
  const code = stringOrNull(value["code"]);
  const reason = stringOrNull(value["reason"]);
  if (code === null || reason === null) return null;
  return { code, reason };
}

function manifestFields(text: string): ManifestFields | null {
  const parsed = attempt("unparsable", "manifest", () => JSON.parse(text));
  if (!parsed.ok || !isRecord(parsed.value)) return null;
  const briefs = parsed.value["briefs"];
  if (!Array.isArray(briefs)) return null;
  const read: ManifestBrief[] = [];
  for (const brief of briefs) {
    if (!isRecord(brief)) continue;
    const path = stringOrNull(brief["brief_path"]);
    if (path === null) continue;
    read.push({
      brief_path: path,
      status: stringOrNull(brief["status"]) ?? "unknown",
      outbox_md: stringOrNull(brief["outbox_md"]),
      question: stringOrNull(brief["question"]),
      error: stringOrNull(brief["error"]),
      model: stringOrNull(brief["model"]),
    });
  }
  const treeClean = parsed.value["tree_clean"];
  return {
    tree_clean: typeof treeClean === "boolean" ? treeClean : null,
    refusal: refusalField(parsed.value["refusal"]),
    briefs: read,
  };
}

function nativeAll(reason: string, briefs: readonly string[]): Settlement {
  return {
    outcome: "native",
    retry: false,
    reason,
    answers: [],
    native: briefs.map((path) => ({
      brief_path: path,
      status: "not-run",
      outbox_md: null,
      question: null,
    })),
  };
}

/** The same brief named two ways (relative and absolute) counts once. */
function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

/** Appended to every native-fallback reason so no caller retries `jig worker`. */
const NO_RETRY_RUN =
  "do not retry jig worker in a loop: run every brief the native way now";

/** A settlement that reads no answer, when the run cannot be read brief by brief. */
function unreadRun(
  exit: number,
  manifest: ManifestFields | null,
  briefs: readonly string[],
): Settlement | null {
  if (manifest?.tree_clean === false)
    return {
      outcome: "abort",
      retry: false,
      reason:
        "the worker run changed the tree it read (tree_clean false): discard every answer, stop and report it; do not retry jig worker in a loop",
      answers: [],
      native: [],
    };
  if (exit === 3) {
    if (manifest !== null && manifest.refusal !== null)
      return nativeAll(
        `jig worker run refused (${manifest.refusal.code}): ${manifest.refusal.reason}; ${NO_RETRY_RUN}`,
        briefs,
      );
    return nativeAll(
      `jig worker run was refused (exit 3): ${NO_RETRY_RUN}`,
      briefs,
    );
  }
  if (manifest !== null && manifest.tree_clean !== true)
    return nativeAll(
      `the worker run's manifest does not say whether the tree it read stayed clean: ${NO_RETRY_RUN}`,
      briefs,
    );
  if (exit !== 0 && exit !== 1 && exit !== 4)
    return nativeAll(`jig worker run exited ${exit}: ${NO_RETRY_RUN}`, briefs);
  if (manifest === null)
    return nativeAll(
      `jig worker run exited ${exit} without a readable manifest: ${NO_RETRY_RUN}`,
      briefs,
    );
  return null;
}

function settledBrief(
  brief: ManifestBrief,
  options: SettleOptions,
): SettledBrief {
  if (brief.status !== "ok")
    return {
      brief_path: brief.brief_path,
      status: brief.status,
      outbox_md: null,
      question: brief.status === "blocked" ? brief.question : null,
    };
  if (
    !modelFits(options.role ?? null, brief.model, options.resolvedModel ?? null)
  )
    return {
      brief_path: brief.brief_path,
      status: "model-mismatch",
      outbox_md: null,
      question: null,
    };
  return {
    brief_path: brief.brief_path,
    status: brief.status,
    outbox_md: brief.outbox_md,
    question: null,
  };
}

/** Each brief the run answered, and each it did not (or left out). */
function sortBriefs(
  manifest: ManifestFields,
  briefs: readonly string[],
  options: SettleOptions,
): { answers: SettledBrief[]; native: SettledBrief[] } {
  const settled = manifest.briefs.map((brief) => settledBrief(brief, options));
  const answers = settled.filter((brief) => brief.outbox_md !== null);
  const native = settled.filter((brief) => brief.outbox_md === null);
  const missing = briefs.filter(
    (path) => !manifest.briefs.some((b) => samePath(b.brief_path, path)),
  );
  for (const path of missing)
    native.push({
      brief_path: path,
      status: "missing",
      outbox_md: null,
      question: null,
    });
  return { answers, native };
}

function outcomeOf(answers: number, native: number): SettleOutcome {
  if (native === 0) return "answers";
  return answers === 0 ? "native" : "partial";
}

export interface SettleOptions {
  /** The role the briefs ran on; a model-bound role checks each brief's own model. */
  role?: string | null;
  /** The model the caller resolved for its own subagents (`null`: none). */
  resolvedModel?: string | null;
}

/**
 * Read a finished `jig worker run`: its exit and its printed manifest
 * (`null` when it printed none). `briefs` are the paths the caller passed,
 * so a brief the manifest leaves out still runs the native way. `options`
 * names the role, so a model-bound role's answer is read only from a brief
 * that ran on the model the caller resolved.
 */
export function settle(
  exit: number,
  manifestText: string | null,
  briefs: readonly string[] = [],
  options: SettleOptions = {},
): Settlement {
  const manifest = manifestText === null ? null : manifestFields(manifestText);
  const unread = unreadRun(exit, manifest, briefs);
  if (unread !== null || manifest === null)
    return unread ?? nativeAll(`no manifest: ${NO_RETRY_RUN}`, briefs);
  const { answers, native } = sortBriefs(manifest, briefs, options);
  const outcome = outcomeOf(answers.length, native.length);
  const mismatched = native.some((brief) => brief.status === "model-mismatch");
  const note = mismatched
    ? `; a ${options.role} brief that ran on another model is never read: the role keeps the model the caller resolved`
    : "";
  const refused = manifest.briefs
    .filter((brief) => brief.status === "refused" && brief.error !== null)
    .map((brief) => brief.error);
  const refusedDetail =
    refused.length === 0 ? "" : ` (${[...new Set(refused)].join("; ")})`;
  const runEvery = `do not retry jig worker for these ${native.length} brief(s): run every one of them the native way now`;
  const how = native.some((brief) => brief.status === "refused")
    ? `refused briefs${refusedDetail} are not retried with jig worker; ${runEvery}`
    : runEvery;
  const reason =
    outcome === "answers"
      ? "every brief answered: read each outbox_md as data"
      : `${native.length} brief(s) ${native.map((b) => b.status).join(", ")}: ${how}${note}`;
  return { outcome, retry: false, reason, answers, native };
}

/** The plugin's own `jig` command, beside this module's directory. */
function pluginRoot(): string {
  return resolve(import.meta.dir, "..");
}

async function runCheck(role: string, dir: string): Promise<CheckRun> {
  const root = pluginRoot();
  const argv = [
    process.execPath,
    "--no-env-file",
    `--config=${join(root, "dispatch", "bunfig.toml")}`,
    join(root, "jig.ts"),
    "worker",
    "check",
    "--role",
    role,
    "--dir",
    dir,
    "--json",
  ];
  const result = await run(argv, { timeoutSec: CHECK_TIMEOUT_SEC });
  return {
    exit: result.timedOut ? 124 : result.code,
    stdout: result.stdout,
    stderr: result.timedOut
      ? `timed out after ${CHECK_TIMEOUT_SEC}s`
      : result.stderr,
  };
}

function takeValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--"))
    fail(USAGE_EXIT, `${flag} needs a value`);
  return value;
}

function wholeNumber(value: string, flag: string): number {
  if (!/^\d+$/.test(value)) fail(USAGE_EXIT, `${flag} takes a whole number`);
  return Number(value);
}

interface Flags {
  values: Map<string, string>;
  briefs: string[];
}

function parseFlags(args: string[], allowed: readonly string[]): Flags {
  const values = new Map<string, string>();
  const briefs: string[] = [];
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index] ?? "";
    if (!allowed.includes(flag)) fail(USAGE_EXIT, `unknown argument ${flag}`);
    const value = takeValue(args, index, flag);
    if (flag === "--brief") briefs.push(value);
    else values.set(flag, value);
  }
  return { values, briefs };
}

const USAGE =
  "usage: worker-delegation.ts admit --role <role> --dir <root> [--model <resolved>] [--briefs <n>]\n" +
  "       worker-delegation.ts settle --role <role> [--model <resolved>] --manifest <file> --exit <code> --brief <path> [--brief <path>]...";

function required(flags: Flags, flag: string): string {
  const value = flags.values.get(flag);
  if (value === undefined) fail(USAGE_EXIT, USAGE);
  return value;
}

async function admitCommand(args: string[]): Promise<number> {
  const flags = parseFlags(args, ["--role", "--dir", "--model", "--briefs"]);
  const role = required(flags, "--role");
  const dir = required(flags, "--dir");
  const briefsFlag = flags.values.get("--briefs");
  const briefs =
    briefsFlag === undefined ? 1 : wholeNumber(briefsFlag, "--briefs");
  const resolved = flags.values.get("--model") || null;
  const check = await runCheck(role, dir);
  console.log(formatJson(admission(role, check, resolved, briefs)));
  return 0;
}

/** The manifest's text, or `null` when the file is missing or unreadable. */
function manifestText(path: string): string | null {
  if (!existsSync(path)) return null;
  const text = attempt("unreadable", "manifest", () =>
    readFileSync(path, "utf8"),
  );
  return text.ok ? text.value : null;
}

function settleCommand(args: string[]): number {
  const flags = parseFlags(args, [
    "--manifest",
    "--exit",
    "--brief",
    "--role",
    "--model",
  ]);
  const path = required(flags, "--manifest");
  const role = required(flags, "--role");
  const exit = wholeNumber(required(flags, "--exit"), "--exit");
  if (flags.briefs.length === 0)
    fail(USAGE_EXIT, "settle needs at least one --brief");
  console.log(
    formatJson(
      settle(exit, manifestText(path), flags.briefs, {
        role,
        resolvedModel: flags.values.get("--model") || null,
      }),
    ),
  );
  return 0;
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "admit") return admitCommand(rest);
  if (command === "settle") return settleCommand(rest);
  fail(USAGE_EXIT, USAGE);
}

if (import.meta.main) runMain("worker-delegation", main);
