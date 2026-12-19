// Scope: runs the base revision's scope planner (scripts/gates-scope.ts) for
// the gate runner, so the routing that decides which generated-file checks a
// change owes is computed by the base's code, never the change's own. That is
// the whole guarantee: the gate runner of the checkout under test still
// chooses the base, reads the answer, applies the skip set and turns the read
// audit on, so this is no second trust boundary beside the required check.
//
// The base is the pull request's base in CI (`JIG_GATES_BASE`, which
// gates.yml sets only for a pull request into main or hub-1.0 whose base
// commit passed its own push run) and the merge base with origin/main in a
// manual run. A named base must be on origin/main or origin/hub-1.0, whose
// commits every push run checks in full. A manual run takes the merge base with origin/main on that same
// footing and does not look for the record of that run. A CI run without a base (a push to main, the nightly run) runs every
// check. The planner and every file it imports are copied out of the base
// commit's objects (never a checkout, so a symlink is never followed) into a
// cache inside the git directory, which no commit can write, and run from
// there. Anything that goes wrong, a base without a planner included, runs
// every check.
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Plan } from "./gates-scope.ts";
import { git, importClosure, revisionTree, TreeError } from "./scope-inputs.ts";

/** The commit a pull request's CI run diffs against (`HEAD^1` in gates.yml). */
export const BASE_ENV = "JIG_GATES_BASE";

const PLANNER = "scripts/gates-scope.ts";
/** The branch a manual run scopes against. */
const MAIN = "origin/main";

/**
 * Remote branches whose push workflows check each pushed tip in full.
 * CI separately checks for a successful push run on the exact base SHA.
 */
export const FULL_RUN_BRANCHES = ["origin/main", "origin/hub-1.0"];
const TIMEOUT_MS = 120_000;

function isCi(env: Record<string, string | undefined>): boolean {
  return env.CI === "true" || env.CI === "1" || Boolean(env.GITHUB_ACTIONS);
}

/** The base commit to scope against, or why the run takes every check. */
export function scopeBase(
  root: string,
  env: Record<string, string | undefined>,
): { base: string } | { reason: string } {
  const named = env[BASE_ENV]?.trim();
  try {
    if (named) {
      const base = git(root, [
        "rev-parse",
        "--verify",
        `${named}^{commit}`,
      ]).trim();
      const misses: string[] = [];
      for (const branch of FULL_RUN_BRANCHES) {
        const on = Bun.spawnSync(
          ["git", "-C", root, "merge-base", "--is-ancestor", base, branch],
          { stdout: "pipe", stderr: "pipe" },
        );
        if (on.exitCode === 0) return { base };
        if (on.exitCode !== 1) misses.push(on.stderr.toString().trim());
      }
      return {
        reason: `${BASE_ENV} names ${base.slice(0, 12)}, which is not on ${FULL_RUN_BRANCHES.join(" or ")}${misses.length ? `: ${misses.join("; ")}` : ""}`,
      };
    }
    if (isCi(env))
      return { reason: `a CI run without ${BASE_ENV} runs every check` };
    return { base: git(root, ["merge-base", "HEAD", MAIN]).trim() };
  } catch (error) {
    return { reason: `no base to scope against: ${message(error)}` };
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Copies the base's planner and its imports under `cache`, once per commit. */
function materialize(root: string, base: string, cache: string): string {
  const dir = join(cache, base);
  if (existsSync(join(dir, ".complete"))) return dir;
  const tree = revisionTree(root, base);
  if (tree.kind(PLANNER) !== "file")
    throw new TreeError(`the base has no ${PLANNER}`);
  const staging = `${dir}.${process.pid}.tmp`;
  rmSync(staging, { recursive: true, force: true });
  for (const file of importClosure(tree, [PLANNER])) {
    mkdirSync(dirname(join(staging, file)), { recursive: true });
    writeFileSync(join(staging, file), tree.read(file));
  }
  writeFileSync(join(staging, ".complete"), "");
  try {
    renameSync(staging, dir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (!existsSync(join(dir, ".complete"))) throw error;
  }
  return dir;
}

/** Where base planners are cached: inside the git directory, out of reach of any commit. */
function plannerCache(root: string): string {
  const common = git(root, ["rev-parse", "--git-common-dir"]).trim();
  return join(resolve(root, common), "jig", "gates-scope");
}

function isPlan(value: unknown): value is Plan {
  if (typeof value !== "object" || value === null) return false;
  const plan = value as Record<string, unknown>;
  if (plan.full === true) return typeof plan.reason === "string";
  const names = (list: unknown) =>
    Array.isArray(list) && list.every((item) => typeof item === "string");
  return (
    plan.full === false &&
    typeof plan.base === "string" &&
    names(plan.run) &&
    names(plan.skip) &&
    (plan.skipStages === undefined || names(plan.skipStages)) &&
    (plan.stagesRun === undefined || typeof plan.stagesRun === "string")
  );
}

/** The base planner's answer for the working tree at `root`. */
export async function basePlan(
  root: string,
  base: string,
  cache?: string,
): Promise<Plan> {
  try {
    const dir = materialize(root, base, cache ?? plannerCache(root));
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        join(dir, PLANNER),
        "--root",
        root,
        "--base",
        base,
      ],
      { cwd: dir, stdout: "pipe", stderr: "pipe", timeout: TIMEOUT_MS },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode !== 0)
      return {
        full: true,
        reason: `the base planner exited ${exitCode}: ${stderr.trim()}`,
      };
    const parsed: unknown = JSON.parse(stdout);
    if (!isPlan(parsed))
      return { full: true, reason: "the base planner answered out of shape" };
    return parsed;
  } catch (error) {
    return {
      full: true,
      reason: `the base planner could not run: ${message(error)}`,
    };
  }
}

/** The plan this run takes: every check under `--full`, else the base's. */
export async function runPlan(
  root: string,
  env: Record<string, string | undefined>,
  full: boolean,
): Promise<Plan> {
  if (full) return { full: true, reason: "--full" };
  const found = scopeBase(root, env);
  if ("reason" in found) return { full: true, reason: found.reason };
  return await basePlan(root, found.base);
}

/** The stage name `scripts/gates.ts` gives the generated-file checks. */
export const GENERATED_STAGE = "bun scripts/check-generated-files.ts";

/** Set to "1" to run the generated-file checks under the read audit. */
export { TRACE_ENV } from "./trace-reads.ts";

/**
 * Whether a run's plan leaves out the gate stage `name`, and the note it
 * prints: why it is left out, or why a scoped run still runs every stage. A
 * plan that runs everything, or names no stages, leaves out none.
 */
export function stageScope(
  plan: Plan,
  name: string,
): { skip: boolean; note?: string } {
  if (plan.full) return { skip: false };
  if (!plan.skipStages?.includes(name))
    return plan.stagesRun === undefined
      ? { skip: false }
      : { skip: false, note: `${name}: runs (${plan.stagesRun})` };
  return {
    skip: true,
    note: `${name}: skipped (the change touches none of its inputs since ${plan.base.slice(0, 12)})`,
  };
}

/** What a run's plan leaves out of the generated-file checks, and the note it prints. */
export function generatedScope(plan: Plan): {
  skip: ReadonlySet<string>;
  note: string;
} {
  if (plan.full)
    return {
      skip: new Set(),
      note: `generated-file checks: all run (${plan.reason})`,
    };
  return {
    skip: new Set(plan.skip),
    note: `generated-file checks: ${plan.run.length} of ${plan.run.length + plan.skip.length} run (inputs changed since ${plan.base.slice(0, 12)})`,
  };
}
