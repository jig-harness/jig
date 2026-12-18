// Scope: the slow-tests baseline (`.config/slow-tests-baseline.yaml`).
// Validates its format, checks that every listed file exists in the working
// tree, and enforces that the baseline can only shrink compared to the merge
// base (adding any new file entry fails). Exit 1 on a finding, 2 when the
// baseline or required base commit cannot be read.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import {
  couldNotCheck,
  type Finding,
  reportFindings,
} from "../lib/findings.ts";
import { checkBase } from "../plugin/skills/changelog/scripts/branches.ts";
import { withoutLeakyGitEnv } from "../plugin/shared/guarded-git-spawn.ts";
import {
  readSlowTestsBaseline,
  SLOW_TESTS_BASELINE_FILE,
  type SlowTestEntry,
} from "./test-durations.ts";

export const BASE_ENV = "JIG_SLOW_TESTS_BASE";
const RULE = "slow-tests-baseline";

type Env = Record<string, string | undefined>;

function gitOutput(
  root: string,
  args: string[],
  env: Env,
): { ok: true; stdout: string } | { ok: false; stderr: string; code: number } {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: withoutLeakyGitEnv(env),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode === 0)
    return { ok: true, stdout: result.stdout.toString() };
  return {
    ok: false,
    stderr: result.stderr.toString().trim(),
    code: result.exitCode,
  };
}

/** Resolve the merge-base commit to compare `.config/slow-tests-baseline.yaml` against. */
function resolveMergeBase(
  root: string,
  explicit: string | null,
  env: Env,
): { sha: string } | { skipped: string } | { error: string } {
  const ci = env.CI === "true" || env.CI === "1";
  const ref = explicit || checkBase(root, null, env);
  if (!ref) {
    const why = "could not determine base branch for slow-tests baseline check";
    return ci || explicit ? { error: why } : { skipped: why };
  }
  const mergeBase = gitOutput(root, ["merge-base", ref, "HEAD"], env);
  if (!mergeBase.ok) {
    const why = `could not resolve merge-base with ${ref}: ${mergeBase.stderr || `git exited ${mergeBase.code}`}`;
    return ci || explicit ? { error: why } : { skipped: why };
  }
  const sha = mergeBase.stdout.trim();
  if (!sha) return { error: `empty merge-base with ${ref}` };
  return { sha };
}

/** Read `.config/slow-tests-baseline.yaml` at `sha`: text when present, null when absent at base. */
function readAtBase(
  root: string,
  sha: string,
  env: Env,
): { text: string | null } | { error: string } {
  // Check whether the file exists in the tree at `sha` before reading it, so a
  // real git error is never mistaken for a file that has not been added yet.
  const listed = gitOutput(
    root,
    ["ls-tree", "-z", sha, "--", SLOW_TESTS_BASELINE_FILE],
    env,
  );
  if (!listed.ok)
    return {
      error: `could not inspect ${SLOW_TESTS_BASELINE_FILE} at ${sha}: ${listed.stderr}`,
    };
  if (!listed.stdout.trim()) return { text: null };
  const shown = gitOutput(
    root,
    ["show", `${sha}:${SLOW_TESTS_BASELINE_FILE}`],
    env,
  );
  if (!shown.ok)
    return {
      error: `could not read ${SLOW_TESTS_BASELINE_FILE} at ${sha}: ${shown.stderr}`,
    };
  return { text: shown.stdout };
}

/** Findings for entries whose file no longer exists in `root`. */
function missingFileFindings(
  root: string,
  entries: readonly SlowTestEntry[],
): Finding[] {
  const findings: Finding[] = [];
  for (const entry of entries) {
    const full = join(root, entry.path);
    if (existsSync(full) && statSync(full).isFile()) continue;
    findings.push({
      rule: RULE,
      file: SLOW_TESTS_BASELINE_FILE,
      problem: `${entry.path} does not exist`,
      remedy: `remove ${entry.path} from ${SLOW_TESTS_BASELINE_FILE}`,
    });
  }
  return findings;
}

/** Findings for entries added compared to the merge base's baseline. */
function addedEntryFindings(
  current: readonly SlowTestEntry[],
  base: readonly SlowTestEntry[],
): Finding[] {
  const allowed = new Set(base.map((entry) => entry.path));
  const findings: Finding[] = [];
  for (const entry of current) {
    if (allowed.has(entry.path)) continue;
    findings.push({
      rule: RULE,
      file: SLOW_TESTS_BASELINE_FILE,
      problem: `${entry.path} was added to the slow-tests baseline, which may only shrink`,
      remedy: `split ${entry.path} so it runs in 90s or less instead of adding it to ${SLOW_TESTS_BASELINE_FILE}`,
    });
  }
  return findings;
}

type BaseComparison = { findings: Finding[]; note: string } | { error: string };

function compareWithMergeBase(
  root: string,
  entries: readonly SlowTestEntry[],
  explicit: string | null,
  env: Env,
): BaseComparison {
  const base = resolveMergeBase(root, explicit, env);
  if ("error" in base) return base;
  if ("skipped" in base)
    return {
      findings: [],
      note: ` (shrink-only check skipped locally: ${base.skipped})`,
    };
  const atBase = readAtBase(root, base.sha, env);
  if ("error" in atBase) return atBase;
  if (atBase.text === null)
    return {
      findings: [],
      note: " (baseline introduced on this branch; shrink-only starts after merge)",
    };
  const parsedBase = readSlowTestsBaseline(atBase.text);
  if (parsedBase.problems.length)
    return {
      error: `base ${SLOW_TESTS_BASELINE_FILE} at ${base.sha} is malformed: ${parsedBase.problems[0]?.problem}`,
    };
  return {
    findings: addedEntryFindings(entries, parsedBase.entries),
    note: "",
  };
}

export function checkSlowTestsBaseline(
  root = ".",
  options: { base?: string | null; env?: Env } = {},
): number {
  const env = options.env ?? process.env;
  let raw: string;
  try {
    raw = readFileSync(join(root, SLOW_TESTS_BASELINE_FILE), "utf8");
  } catch (error) {
    return couldNotCheck(
      RULE,
      `${SLOW_TESTS_BASELINE_FILE}: ${String(error)}`,
      env,
    );
  }
  const { entries, problems } = readSlowTestsBaseline(raw);
  const findings: Finding[] = problems.map(({ where, problem }) => ({
    rule: RULE,
    file: SLOW_TESTS_BASELINE_FILE,
    problem: `${where}: ${problem}`,
    remedy: `follow the format ${SLOW_TESTS_BASELINE_FILE}'s header describes`,
  }));
  findings.push(...missingFileFindings(root, entries));

  const explicit = options.base ?? (env[BASE_ENV]?.trim() || null);
  const compared = compareWithMergeBase(root, entries, explicit, env);
  if ("error" in compared) {
    if (findings.length) reportFindings(findings, env);
    couldNotCheck(RULE, compared.error, env);
    return findings.length ? 1 : 2;
  }
  findings.push(...compared.findings);

  if (findings.length) {
    reportFindings(findings, env);
    return 1;
  }
  console.log(
    `${RULE}: OK — ${entries.length} baselined slow test file(s), each exists and no entries were added${compared.note}`,
  );
  return 0;
}

if (import.meta.main)
  cli(() => {
    const args = process.argv.slice(2);
    let root = ".";
    let base: string | null = null;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === "--base") {
        const value = args[++i];
        if (!value)
          return couldNotCheck(
            RULE,
            "usage: check-slow-tests-baseline.ts [--base <ref>] [root]",
          );
        base = value;
      } else if (arg?.startsWith("--base=")) {
        const value = arg.slice("--base=".length);
        if (!value)
          return couldNotCheck(
            RULE,
            "usage: check-slow-tests-baseline.ts [--base <ref>] [root]",
          );
        base = value;
      } else if (arg) {
        root = arg;
      }
    }
    return checkSlowTestsBaseline(root, { base });
  });
