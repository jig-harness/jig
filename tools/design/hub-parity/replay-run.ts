/**
 * Run the replay before a deletion (design/hub-parity/README.md § Replays
 * before a deletion): install the last captured release's full tree outside
 * the checkout, prove its shipped files are the captured bytes, run the
 * release's own checks of every area a deletion removes, each cold and then
 * warm, and archive the result with the release's commit.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { isShipped } from "../../plugin/artifact.ts";
import { loadReleases, readInventory } from "./baseline.ts";
import { treeDigest } from "./release.ts";
import {
  type AreaRun,
  deletionRows,
  type ReplayRecord,
  readDeletions,
  replayPath,
  REPLAYS_DIR,
  type RunTiming,
  runAreas,
} from "./replay.ts";

/** The release's own test command; the area follows it. */
const RUNNER = ["bun", "scripts/test.ts"];
/** How many failing test names a run archives. */
const FAILURES_KEPT = 20;
/** Environment a dispatched or driven session sets that must not reach the release's tests. */
const SESSION_ENV =
  /^((?!JIG_CHROMIUM$|JIG_TEST_CHROMIUM$)JIG_|DRIVE_PR_|CLAUDE_CODE_|CLAUDECODE$|CI$)/;

/** A replay that cannot proceed: no captured release, a missing tag or a tree that is not the captured bytes. */
export class ReplayError extends Error {
  readonly code = "release-replay";
}

export interface ReplayOptions {
  /** Repeat every area's run on the same install to time it warm. */
  warm: boolean;
  /** How long one area's run may take, lock wait included. */
  timeoutMs: number;
  /** Prints progress. */
  log: (line: string) => void;
}

function spawnOk(cmd: string[], cwd: string, what: string): void {
  const result = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0)
    throw new ReplayError(`${what}: ${result.stderr.toString().trim()}`);
}

/**
 * The release's whole tree, outside the checkout, with its dependencies
 * installed. It is a shallow checkout of the release tag, not an exported
 * archive: the release's own checks run in a checkout, as its CI ran them,
 * and some refuse or read what a checkout holds.
 */
function install(
  repo: string,
  record: { tag: string; commit: string; digest: string; files: number },
): { root: string; installMs: number } {
  const root = mkdtempSync(join(tmpdir(), "jig-hub-replay-"));
  if (!relative(repo, root).startsWith("..")) {
    rmSync(root, { recursive: true, force: true });
    throw new ReplayError(
      `the install directory ${root} is inside the checkout`,
    );
  }
  try {
    spawnOk(["git", "init", "-q"], root, "git init");
    spawnOk(
      [
        "git",
        "fetch",
        "-q",
        "--depth",
        "1",
        "--no-tags",
        `file://${repo}`,
        `refs/tags/${record.tag}`,
      ],
      root,
      `git fetch ${record.tag}`,
    );
    spawnOk(
      ["git", "checkout", "-q", "--detach", "FETCH_HEAD"],
      root,
      "git checkout",
    );
    const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: root });
    if (head.stdout.toString().trim() !== record.commit)
      throw new ReplayError(
        `${record.tag}: the checked-out commit is not the captured ${record.commit}`,
      );
    const shipped = treeDigest(root, isShipped);
    if (shipped.digest !== record.digest || shipped.files !== record.files)
      throw new ReplayError(
        `${record.tag}: the installed tree's shipped files are not the captured release's bytes`,
      );
    const started = performance.now();
    spawnOk(
      ["bun", "install", "--frozen-lockfile", "--ignore-scripts"],
      root,
      "bun install",
    );
    return { root, installMs: Math.round(performance.now() - started) };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function sessionFreeEnv(cache: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined && !SESSION_ENV.test(key)) env[key] = value;
  env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = cache;
  return env;
}

const count = (text: string, label: string): number =>
  Number(new RegExp(`^\\s*(\\d+) ${label}$`, "m").exec(text)?.[1] ?? 0);

/** What one run of an area's checks printed, timed from the moment it held the host's test lock. */
async function runArea(
  root: string,
  area: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<Omit<AreaRun, "cold" | "warm"> & { timing: RunTiming }> {
  const spawned = performance.now();
  let started = spawned;
  let firstFailure: number | null = null;
  const failures: string[] = [];
  let output = "";
  const child = Bun.spawn([...RUNNER, `./${area}/`], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const read = async (stream: ReadableStream<Uint8Array>) => {
    let pending = "";
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        output += `${line}\n`;
        if (line.startsWith("resource lock: took")) started = performance.now();
        const failed = /^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/.exec(line.trim());
        if (failed) {
          firstFailure ??= performance.now();
          if (failures.length < FAILURES_KEPT) failures.push(failed[1] ?? "");
        }
      }
    }
    output += pending + decoder.decode();
  };
  await Promise.all([read(child.stdout), read(child.stderr)]);
  const exit = await child.exited;
  clearTimeout(timer);
  const ended = performance.now();
  const ran = /Ran (\d+) tests? across (\d+) files?/.exec(output);
  return {
    area,
    testFiles: Number(ran?.[2] ?? 0),
    tests: Number(ran?.[1] ?? 0),
    failed: count(output, "fail"),
    skipped: count(output, "skip"),
    exit,
    failures,
    timing: {
      wallMs: Math.round(ended - started),
      firstFailureMs:
        firstFailure === null ? null : Math.round(firstFailure - started),
      lockWaitMs: Math.round(started - spawned),
    },
  };
}

/** Replay every area a deletion removes against the last captured release and write its record. */
export async function replayRelease(
  repo: string,
  parityDir: string,
  options: ReplayOptions,
): Promise<ReplayRecord> {
  const deletions = readDeletions(parityDir);
  if (typeof deletions === "string") throw new ReplayError(deletions);
  if (deletions.length === 0)
    throw new ReplayError("the deletion list names no deletion to replay");
  const { index, records } = loadReleases(parityDir);
  const tag = index?.releases.at(-1);
  const captured = records.find((r) => r.tag === tag);
  if (tag === undefined || captured === undefined)
    throw new ReplayError("no captured release to replay against");
  const { root, installMs } = install(repo, captured);
  const cache = mkdtempSync(join(tmpdir(), "jig-hub-replay-cache-"));
  try {
    const env = sessionFreeEnv(cache);
    const areas = runAreas(deletions);
    for (const area of areas)
      if (!existsSync(join(root, area)))
        throw new ReplayError(`${tag} has no ${area} to replay`);
    const runs: AreaRun[] = [];
    for (const area of areas) {
      options.log(`${tag}: replaying ${area} (cold)`);
      const { timing, ...run } = await runArea(
        root,
        area,
        env,
        options.timeoutMs,
      );
      options.log(
        `${tag}: ${area}: ${run.tests} tests, ${run.failed} failed, exit ${run.exit}, ${timing.wallMs} ms`,
      );
      runs.push({ ...run, cold: timing, warm: null });
    }
    if (options.warm)
      for (const run of runs) {
        options.log(`${tag}: replaying ${run.area} (warm)`);
        const again = await runArea(root, run.area, env, options.timeoutMs);
        run.warm = again.timing;
        if (again.exit !== 0 || again.failed > 0) {
          run.exit = run.exit || again.exit;
          run.failed = Math.max(run.failed, again.failed);
          run.failures = [...new Set([...run.failures, ...again.failures])];
        }
      }
    const record: ReplayRecord = {
      tag,
      commit: captured.commit,
      digest: captured.digest,
      files: captured.files,
      runner: `${RUNNER.join(" ")} ./<area>/ in the release's own tree, installed outside the checkout`,
      bun: Bun.version,
      installMs,
      runs,
      workflows: deletionRows(deletions, readInventory(parityDir)),
    };
    mkdirSync(join(parityDir, REPLAYS_DIR), { recursive: true });
    writeFileSync(
      replayPath(parityDir, tag),
      `${JSON.stringify(
        {
          $comment:
            "tools/design/replay-hub-release.ts writes this record; do not edit it by hand.",
          ...record,
        },
        null,
        2,
      )}\n`,
    );
    return record;
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
}
