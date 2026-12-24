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
import { isAbsolute, join, relative, sep } from "node:path";
import { isShipped } from "../../plugin/artifact.ts";
import {
  readBounded,
  readWithin,
  settleRooted,
  spawnRooted,
} from "../../../lib/tree-root.ts";
import { withoutLeakyGitEnv } from "../../../plugin/shared/guarded-git-spawn.ts";
import { loadReleases, type ReleaseRecord, readInventory } from "./baseline.ts";
import { treeDigest } from "./release.ts";
import {
  type AreaRun,
  type Deletion,
  deletionRows,
  provenRuns,
  type ReplayRecord,
  readDeletions,
  replayPath,
  REPLAYS_DIR,
  type RunTiming,
  runAreas,
} from "./replay.ts";

/** The release's own test command; the area follows it. */
const RUNNER = ["bun", "scripts/test.ts"];
/** How long one setup command may run before its process tree is ended. */
const SETUP_TIMEOUT_SEC = 1800;
/** How many failing test names a run archives. */
const FAILURES_KEPT = 20;
/** Environment a dispatched or driven session sets that must not reach the release's tests. */
const SESSION_ENV =
  /^((?!JIG_CHROMIUM$|JIG_TEST_CHROMIUM$)JIG_|DRIVE_PR_|CLAUDE_CODE_|CLAUDECODE$|CI$)/;
const FAILED_LINE = /^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/;

/** A replay that cannot proceed: no captured release, a missing tag or a tree that is not the captured bytes. */
export class ReplayError extends Error {
  readonly code = "release-replay";
}

export interface ReplayOptions {
  /** Repeat every area's run on the same install to time it warm. */
  warm: boolean;
  /** Keep each passing archived run of the same release bytes, and run the rest. */
  missing: boolean;
  /** How long one area's run may take, lock wait included. */
  timeoutMs: number;
  /** Prints progress. */
  log: (line: string) => void;
}

export async function spawnOk(
  cmd: string[],
  cwd: string,
  what: string,
  timeoutSec = SETUP_TIMEOUT_SEC,
): Promise<string> {
  const tree = spawnRooted(cmd, {
    cwd,
    env: withoutLeakyGitEnv(),
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec,
  });
  const settled = settleRooted(tree);
  const output = Promise.all([
    readBounded(tree.child.stdout, settled),
    readBounded(tree.child.stderr, settled),
  ]);
  const [
    { end, rootGone: gone, cleanupError: cleanup, timedOut },
    [stdout, stderr],
  ] = await Promise.all([settled, output]);
  tree.release();
  const failed =
    timedOut ||
    !end.reported ||
    !gone ||
    cleanup !== undefined ||
    !stdout.complete ||
    !stderr.complete ||
    end.code !== 0;
  if (failed) {
    const reason =
      cleanup ??
      (timedOut
        ? `timed out after ${timeoutSec}s`
        : end.startError?.message || stderr.text.trim() || `exit ${end.code}`);
    throw new ReplayError(`${what}: ${reason}`);
  }
  return stdout.text.trim();
}

/** A fresh directory outside the checkout. */
function outsideDir(repo: string, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const rel = relative(repo, dir);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return dir;
  rmSync(dir, { recursive: true, force: true });
  throw new ReplayError(`the install directory ${dir} is inside the checkout`);
}

/**
 * Check out the release tag shallowly, not as an exported archive: the
 * release's own checks run in a checkout, as its CI ran them, and some refuse
 * or read what a checkout holds.
 */
async function checkoutTag(
  root: string,
  repo: string,
  record: ReleaseRecord,
): Promise<void> {
  await spawnOk(["git", "init", "-q"], root, "git init");
  const ref = `refs/tags/${record.tag}`;
  const fetch = ["git", "fetch", "-q", "--depth", "1", "--no-tags"];
  await spawnOk(
    [...fetch, `file://${repo}`, ref],
    root,
    `git fetch ${record.tag}`,
  );
  await spawnOk(
    ["git", "checkout", "-q", "--detach", "FETCH_HEAD"],
    root,
    "git checkout",
  );
  const head = await spawnOk(
    ["git", "rev-parse", "HEAD"],
    root,
    "git rev-parse",
  );
  if (head !== record.commit)
    throw new ReplayError(
      `${record.tag}: the checked-out commit is not the captured ${record.commit}`,
    );
}

function verifyShipped(root: string, record: ReleaseRecord): void {
  const shipped = treeDigest(root, isShipped);
  if (shipped.digest !== record.digest || shipped.files !== record.files)
    throw new ReplayError(
      `${record.tag}: the installed tree's shipped files are not the captured release's bytes`,
    );
}

/** The release's whole tree, outside the checkout, with its dependencies installed. */
async function install(
  repo: string,
  record: ReleaseRecord,
): Promise<{ root: string; installMs: number }> {
  const root = outsideDir(repo, "jig-hub-replay-");
  try {
    await checkoutTag(root, repo, record);
    verifyShipped(root, record);
    const started = performance.now();
    const args = ["bun", "install", "--frozen-lockfile", "--ignore-scripts"];
    await spawnOk(args, root, "bun install");
    return { root, installMs: Math.round(performance.now() - started) };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

function sessionFreeEnv(cache: string): Record<string, string> {
  const kept = Object.entries(withoutLeakyGitEnv()).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && !SESSION_ENV.test(entry[0]),
  );
  return {
    ...Object.fromEntries(kept),
    JIG_REQUIRE_BROWSER: "1",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: cache,
  };
}

/** The last match in a run's output: its own summary comes after any a test printed. */
function lastMatch(
  text: string,
  pattern: RegExp,
): RegExpMatchArray | undefined {
  return [...text.matchAll(new RegExp(pattern, "gm"))].at(-1);
}

const count = (text: string, label: string): number =>
  Number(lastMatch(text, new RegExp(`^\\s*(\\d+) ${label}$`))?.[1] ?? 0);

/** What one run printed, as it printed it: when it held the test lock and when a test first failed. */
class RunWatch {
  readonly spawned = performance.now();
  started = this.spawned;
  firstFailure: number | null = null;
  readonly failures: string[] = [];
  output = "";

  line(line: string): void {
    this.output += `${line}\n`;
    if (line.startsWith("resource lock: took"))
      this.started = performance.now();
    const failed = FAILED_LINE.exec(line.trim());
    if (failed === null) return;
    this.firstFailure ??= performance.now();
    if (this.failures.length < FAILURES_KEPT)
      this.failures.push(failed[1] ?? "");
  }

  async read(
    stream: ReadableStream<Uint8Array>,
    ended: Promise<unknown>,
  ): Promise<boolean> {
    const decoder = new TextDecoder();
    let pending = "";
    const complete = await readWithin(stream, ended, (chunk) => {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split(
        "\n",
      );
      pending = lines.pop() ?? "";
      for (const line of lines) this.line(line);
    });
    this.line(pending + decoder.decode());
    return complete;
  }

  timing(ended: number): RunTiming {
    const since = (at: number) => Math.round(at - this.started);
    return {
      wallMs: since(ended),
      firstFailureMs:
        this.firstFailure === null ? null : since(this.firstFailure),
      lockWaitMs: Math.round(this.started - this.spawned),
    };
  }
}

export type TimedRun = Omit<AreaRun, "cold" | "warm"> & {
  timing: RunTiming;
};

/** One run of an area's checks, timed from the moment it held the host's test lock. */
export async function runArea(
  root: string,
  area: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<TimedRun> {
  const watch = new RunWatch();
  const tree = spawnRooted([...RUNNER, `./${area}/`], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: timeoutMs / 1000,
  });
  const settled = settleRooted(tree);
  const output = Promise.all([
    watch.read(tree.child.stdout, settled),
    watch.read(tree.child.stderr, settled),
  ]);
  const [
    { end, rootGone: gone, cleanupError: cleanup, timedOut },
    [stdoutRead, stderrRead],
  ] = await Promise.all([settled, output]);
  tree.release();
  const failed =
    timedOut ||
    !end.reported ||
    !gone ||
    cleanup !== undefined ||
    !stdoutRead ||
    !stderrRead;
  const ran = lastMatch(watch.output, /Ran (\d+) tests? across (\d+) files?/);
  return {
    area,
    testFiles: Number(ran?.[2] ?? 0),
    tests: Number(ran?.[1] ?? 0),
    failed: count(watch.output, "fail"),
    skipped: count(watch.output, "skip"),
    exit: failed ? -1 : end.code,
    failures: watch.failures,
    timing: watch.timing(performance.now()),
  };
}

/** The deletion list and the last captured release it replays against. */
function target(parityDir: string): {
  deletions: Deletion[];
  captured: ReleaseRecord;
} {
  const deletions = readDeletions(parityDir);
  if (typeof deletions === "string") throw new ReplayError(deletions);
  if (deletions.length === 0)
    throw new ReplayError("the deletion list names no deletion to replay");
  const { index, records } = loadReleases(parityDir);
  const tag = index?.releases.at(-1);
  const captured = records.find((r) => r.tag === tag);
  if (captured === undefined)
    throw new ReplayError("no captured release to replay against");
  return { deletions, captured };
}

/** Record a warm run's own counts and timing beside its cold run's. */
function withWarm(run: AreaRun, again: TimedRun): AreaRun {
  return {
    ...run,
    warm: {
      testFiles: again.testFiles,
      tests: again.tests,
      failed: again.failed,
      skipped: again.skipped,
      exit: again.exit,
      failures: again.failures,
      ...again.timing,
    },
  };
}

async function runAll(
  root: string,
  areas: string[],
  env: Record<string, string>,
  options: ReplayOptions,
): Promise<AreaRun[]> {
  const runs: AreaRun[] = [];
  for (const area of areas) {
    options.log(`replaying ${area} (cold)`);
    const { timing, ...run } = await runArea(
      root,
      area,
      env,
      options.timeoutMs,
    );
    options.log(
      `${area}: ${run.tests} tests, ${run.failed} failed, exit ${run.exit}, ${timing.wallMs} ms`,
    );
    runs.push({ ...run, cold: timing, warm: null });
  }
  if (!options.warm) return runs;
  const warmed: AreaRun[] = [];
  for (const run of runs) {
    options.log(`replaying ${run.area} (warm)`);
    warmed.push(
      withWarm(run, await runArea(root, run.area, env, options.timeoutMs)),
    );
  }
  return warmed;
}

function writeRecord(parityDir: string, record: ReplayRecord): void {
  mkdirSync(join(parityDir, REPLAYS_DIR), { recursive: true });
  const $comment =
    "tools/design/replay-hub-release.ts writes this record; do not edit it by hand.";
  writeFileSync(
    replayPath(parityDir, record.tag),
    `${JSON.stringify({ $comment, ...record }, null, 2)}\n`,
  );
}

/** Replay every area a deletion removes against the last captured release and write its record. */
export async function replayRelease(
  repo: string,
  parityDir: string,
  options: ReplayOptions,
): Promise<ReplayRecord> {
  const { deletions, captured } = target(parityDir);
  const listed = runAreas(deletions);
  const kept = options.missing
    ? provenRuns(parityDir, captured, listed, options.warm)
    : [];
  const areas = listed.filter(
    (area) => !kept.some((run) => run.area === area),
  );
  const cache = outsideDir(repo, "jig-hub-replay-cache-");
  let root: string | null = null;
  try {
    const installed = await install(repo, captured);
    root = installed.root;
    const tree = installed.root;
    const missing = areas.filter((area) => !existsSync(join(tree, area)));
    if (missing.length > 0)
      throw new ReplayError(
        `${captured.tag} has no ${missing.join(", ")} to replay`,
      );
    const ran = await runAll(tree, areas, sessionFreeEnv(cache), options);
    const runs = [...kept, ...ran].sort((a, b) => a.area.localeCompare(b.area));
    const record: ReplayRecord = {
      tag: captured.tag,
      commit: captured.commit,
      digest: captured.digest,
      files: captured.files,
      runner: `${RUNNER.join(" ")} ./<area>/ in the release's own tree, installed outside the checkout`,
      bun: Bun.version,
      installMs: installed.installMs,
      runs,
      workflows: deletionRows(deletions, readInventory(parityDir)),
    };
    writeRecord(parityDir, record);
    return record;
  } finally {
    if (root !== null) rmSync(root, { recursive: true, force: true });
    rmSync(cache, { recursive: true, force: true });
  }
}
