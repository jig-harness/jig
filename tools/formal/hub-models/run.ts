import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { currentMs } from "../../../plugin/shared/time.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../../plugin/shared/guarded-git-spawn.ts";
import { sha256 } from "./catalog-ops.ts";
import {
  type CheckResult,
  type CheckSpec,
  planIndex,
  runCheck,
  type RunContext,
} from "./checks.ts";
import type { HubModelIndex } from "./index-types.ts";
import { javaMajor, startSharedServer } from "./server.ts";
import { INDEX_PATH } from "./static-check.ts";
import { type WarmOutcome, warmRustEvaluator } from "./warm.ts";

export const DEFAULT_OUT = ".context/hub-models";
const MIN_JAVA = 21;

export interface RunRecord {
  readonly schema: 1;
  /** The commit the run checked; the indexed models are digest-pinned as well. */
  readonly revision: string;
  readonly dirty: boolean;
  readonly indexSha256: string;
  readonly tools: HubModelIndex["tools"] & { readonly javaMajor: number };
  readonly selection: {
    readonly mode: "all" | "affected" | "named";
    readonly rules: readonly string[];
    readonly reason: string;
  };
  /** The models checked: path, digest and the bounds the index declares. */
  readonly models: readonly {
    readonly rule: string;
    readonly path: string;
    readonly sha256: string;
    readonly bounds: HubModelIndex["rules"][number]["bounds"];
  }[];
  readonly sharedServer: boolean;
  readonly jobs: number;
  /** Wall time of the whole run, in ms. */
  readonly wallMs: number;
  /** Time until the first check that failed finished, or null when none failed. */
  readonly firstFailureMs: number | null;
  /** The longest single check: the slowest chain of dependent work here. */
  readonly slowest: { readonly check: string; readonly ms: number } | null;
  readonly passed: number;
  readonly failed: number;
  readonly checks: readonly CheckResult[];
}

export interface RunOptions {
  readonly root: string;
  readonly index: HubModelIndex;
  readonly env: Record<string, string | undefined>;
  readonly outDir: string;
  readonly rules?: ReadonlySet<string>;
  readonly jobs: number;
  readonly selection: RunRecord["selection"];
  /** Run a check a hook can stand in for; used by tests of the runner itself. */
  readonly run?: (
    spec: CheckSpec,
    ctx: RunContext,
    timeoutMs: number,
  ) => Promise<CheckResult>;
  /** Warm the Rust evaluator in place of the real probe; for tests. */
  readonly warm?: (
    scratch: string,
    endpoint: string | undefined,
  ) => Promise<WarmOutcome>;
  readonly useSharedServer?: boolean;
}

export interface Outcome {
  readonly record?: RunRecord;
  /** The run could not be made at all (a tool is missing). */
  readonly couldNotRun?: string;
}

function git(root: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: root,
    env: withoutLeakyGitEnv(),
    encoding: "utf8",
  });
  return result.status === 0 ? String(result.stdout).trim() : "";
}

async function pool<T, R>(
  items: readonly T[],
  width: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    for (;;) {
      const at = next++;
      const item = items[at];
      if (item === undefined) return;
      results[at] = await work(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, lane),
  );
  return results;
}

/** Warm the Rust evaluator before the checks run in parallel: a counterexample
    makes Quint install it in place, so one probe runs before the pool. */
async function warmBeforeChecks(
  options: RunOptions,
  index: HubModelIndex,
  env: Record<string, string | undefined>,
  scratch: string,
  endpoint: string | undefined,
  specs: readonly CheckSpec[],
): Promise<WarmOutcome | undefined> {
  if (specs.length === 0) return undefined;
  const warm =
    options.warm ??
    (options.run === undefined
      ? (warmScratch: string, at: string | undefined) =>
          warmRustEvaluator(index, env, warmScratch, at)
      : undefined);
  return warm === undefined ? undefined : await warm(scratch, endpoint);
}

/** Run the planned checks of the selected rules under one shared server. */
export async function runModels(options: RunOptions): Promise<Outcome> {
  const { root, index, env } = options;
  const java = await javaMajor(env);
  if (java.major === undefined || java.major < MIN_JAVA)
    return {
      couldNotRun:
        java.problem ??
        `Java ${java.major} found; Apalache ${index.tools.apalache} needs ${MIN_JAVA} or newer`,
    };
  const specs = planIndex(index, options.rules);
  const started = currentMs();
  mkdirSync(join(root, options.outDir), { recursive: true });
  const scratch = mkdtempSync(join(root, options.outDir, "scratch-"));
  const server =
    options.useSharedServer === false || specs.length === 0
      ? undefined
      : await startSharedServer(index, env, scratch);
  const ctx: RunContext = {
    root,
    index,
    outDir: options.outDir,
    env,
    ...(server === undefined ? {} : { endpoint: server.endpoint }),
  };
  const run = options.run ?? runCheck;
  const jobs = server === undefined ? 1 : options.jobs;
  let firstFailureMs: number | null = null;
  try {
    const warmed = await warmBeforeChecks(
      options,
      index,
      env,
      scratch,
      server?.endpoint,
      specs,
    );
    if (warmed !== undefined && !warmed.ok)
      return { couldNotRun: warmed.failure.reason };
    const checks = await pool(specs, jobs, async (spec) => {
      const result = await run(spec, ctx, index.timeoutMs);
      if (result.outcome === "fail" && firstFailureMs === null)
        firstFailureMs = currentMs() - started;
      return result;
    });
    const slowest = checks.reduce<CheckResult | undefined>(
      (a, b) => (a === undefined || b.ms > a.ms ? b : a),
      undefined,
    );
    const record: RunRecord = {
      schema: 1,
      revision: git(root, ["rev-parse", "HEAD"]) || "unknown",
      dirty:
        git(root, [
          "status",
          "--porcelain",
          "--",
          "formal",
          "tools/formal",
          "design/hub-protocol",
        ]) !== "",
      indexSha256: sha256(readIndexBytes(root)),
      tools: { ...index.tools, javaMajor: java.major },
      selection: options.selection,
      models: index.rules
        .filter((r) => options.rules === undefined || options.rules.has(r.id))
        .map((r) => ({
          rule: r.id,
          path: r.model.path,
          sha256: r.model.sha256,
          bounds: r.bounds,
        })),
      sharedServer: server !== undefined,
      jobs,
      wallMs: currentMs() - started,
      firstFailureMs,
      slowest:
        slowest === undefined
          ? null
          : { check: `${slowest.rule}/${slowest.id}`, ms: slowest.ms },
      passed: checks.filter((c) => c.outcome === "pass").length,
      failed: checks.filter((c) => c.outcome === "fail").length,
      checks,
    };
    writeFileSync(
      join(root, options.outDir, "run-record.json"),
      `${JSON.stringify(record, null, 2)}\n`,
    );
    return { record };
  } finally {
    server?.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
}

function readIndexBytes(root: string): Uint8Array {
  return readFileSync(join(root, INDEX_PATH));
}

/** The options of a run over the selected rules. */
export function runOptions(
  index: HubModelIndex,
  selection: {
    readonly mode: RunRecord["selection"]["mode"];
    readonly rules: ReadonlySet<string> | undefined;
    readonly reason: string;
  },
  root: string,
  outDir: string,
  jobs: number,
): RunOptions {
  const names = [...(selection.rules ?? index.rules.map((r) => r.id))];
  return {
    root,
    index,
    env: process.env,
    outDir,
    jobs,
    ...(selection.rules === undefined ? {} : { rules: selection.rules }),
    selection: { mode: selection.mode, rules: names, reason: selection.reason },
  };
}

/** One line for a person: counts, wall time, the first failure and the slowest check. */
export function summaryLine(record: RunRecord, outDir: string): string {
  const first = record.firstFailureMs ?? "none";
  const slow = record.slowest ?? { check: "none", ms: 0 };
  return (
    `${record.passed} passed, ${record.failed} failed in ${record.wallMs} ms ` +
    `(${record.selection.mode}: ${record.selection.reason}); first failure ${first} ms; ` +
    `slowest ${slow.check} ${slow.ms} ms; record ${join(outDir, "run-record.json")}`
  );
}
