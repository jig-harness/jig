/**
 * The process runtime lists a repository's sessions from one scan of the
 * host's processes, whatever the number of its worktrees: a scan per worktree
 * is a blocking spawn each, on the event loop every repository's observe
 * shares.
 */
import { expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { localProbe } from "../lib/runtime/process.ts";

const WORKTREES = 12;

it.skipIf(process.platform === "win32")(
  "scans the host once for every worktree of a repository",
  () => {
    const root = mkdtempSync(join(tmpdir(), "process-scan-"));
    try {
      const home = join(root, "home");
      const repo = join(root, "repo");
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      const git = (...argv: string[]) => {
        const out = Bun.spawnSync(
          [
            "git",
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-C",
            repo,
            ...argv,
          ],
          { env: { ...process.env, HOME: home } },
        );
        expectSpawnExit(out, 0);
      };
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "fixture");
      for (let i = 0; i < WORKTREES; i++)
        git("worktree", "add", "-q", "-b", `b${i}`, join(root, `wt${i}`));
      const holder = join(root, "wt3");
      const fixture = join(root, "fixture.ts");
      writeFileSync(
        fixture,
        `
import { processRuntime } from ${JSON.stringify(resolve(import.meta.dir, "../lib/runtime/process.ts"))};
const calls: string[][] = [];
const holder = ${JSON.stringify(holder)};
const runtime = processRuntime(
  { runtimeTimeoutMs: 8_000, workspaceTimeoutMs: 8_000 },
  async (argv) => {
    calls.push(argv);
    return {
      status: 0,
      stdout: "/proc/1\\t/\\n/proc/4242\\t" + holder + "/sub\\n",
      stderr: "",
    };
  },
);
const listed = await runtime.sessions(
  { path: ${JSON.stringify(repo)}, slug: "example-org/example-repo", defaultBranch: "main" },
  { keys: null, branchPattern: "", pullRequests: [] },
);
if (!listed.ok) throw new Error(listed.reason);
const bounded = processRuntime(
  { runtimeTimeoutMs: 50, workspaceTimeoutMs: 8_000 },
  async (argv) => argv.length === 3
    ? { status: 0, stdout: "/proc/4242\\t" + holder + "/sub\\n", stderr: "" }
    : new Promise(() => {}),
);
const watchdog = setTimeout(() => { throw new Error("carrier probe exceeded the scan deadline"); }, 1_000);
const boundedListing = await bounded.sessions(
  { path: ${JSON.stringify(repo)}, slug: "example-org/example-repo", defaultBranch: "main" },
  { keys: null, branchPattern: "", pullRequests: [] },
);
clearTimeout(watchdog);
if (!boundedListing.ok) throw new Error(boundedListing.reason);
console.log(JSON.stringify({
  // The listing takes three words; a carrier probe adds its entry and pids.
  calls: calls.filter((c) => c.length === 3).length,
  carrierProbes: calls.filter((c) => c.length > 3).length,
  trees: listed.workspaces.length,
  timedOutHolder: boundedListing.workspaces.find((w) => w.path === holder)?.unverifiableTerminals,
  timedOutReason: boundedListing.workspaces.find((w) => w.path === holder)?.unverifiableReason,
  timedOutReasons: Object.fromEntries(
    boundedListing.workspaces.map((w) => [
      w.path.split("/").pop(),
      w.unverifiableReason,
    ]),
  ),
  unverifiable: Object.fromEntries(
    listed.workspaces.map((w) => [w.path.split("/").pop(), w.unverifiableTerminals]),
  ),
}));
`,
      );
      const child = Bun.spawnSync([process.execPath, fixture], {
        cwd: root,
        env: { ...process.env, HOME: home },
      });
      expectSpawnExit(child, 0);
      const seen = JSON.parse(child.stdout.toString().trim());
      expect(seen.trees).toBe(WORKTREES + 1);
      expect(seen.calls).toBe(1);
      expect(seen.timedOutHolder).toBe(1);
      expect(seen.timedOutReason).toBe(
        "the carrier probe reached the runtime scan deadline",
      );
      expect(seen.timedOutReasons).toEqual({
        wt3: "the carrier probe reached the runtime scan deadline",
      });
      // Only the one tree with a holder asks which of them its hook started.
      expect(seen.carrierProbes).toBe(1);
      // Each worktree is judged on the one answer: only the one a process works in has a terminal.
      expect(seen.unverifiable).toEqual(
        Object.fromEntries([
          ["repo", 0],
          ...Array.from({ length: WORKTREES }, (_, i) => [
            `wt${i}`,
            i === 3 ? 1 : 0,
          ]),
        ]),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  90_000,
);

it.skipIf(process.platform === "win32")(
  "reads a probe a signal ended part way through as no answer, and keeps messages untranslated",
  async () => {
    const probe = localProbe(10);
    const whole = await probe(["sh", "-c", 'printf "%s" "$LC_ALL"']);
    expect(whole).toEqual({ status: 0, stdout: "C", stderr: "" });
    const killed = await probe([
      "sh",
      "-c",
      "printf '/proc/1\\t/\\n'; kill -9 $$",
    ]);
    expect(killed.status).toBe(-1);
  },
);

it.skipIf(process.platform === "win32")(
  "sessionsOnce shares one host process and cwd scan across multiple repositories",
  () => {
    const root = mkdtempSync(join(tmpdir(), "jig-process-once-"));
    try {
      const home = join(root, "home");
      mkdirSync(home, { recursive: true });
      const repoA = join(root, "repo-a");
      const repoB = join(root, "repo-b");
      for (const repo of [repoA, repoB]) {
        mkdirSync(repo, { recursive: true });
        for (const args of [
          ["init", "-q", "-b", "main"],
          ["commit", "-q", "--allow-empty", "-m", "init"],
        ]) {
          const out = Bun.spawnSync(
            [
              "git",
              "-c",
              "user.name=Fixture",
              "-c",
              "user.email=fixture@example.invalid",
              "-C",
              repo,
              ...args,
            ],
            { env: { ...process.env, HOME: home } },
          );
          expectSpawnExit(out, 0);
        }
      }
      const fixture = join(root, "run.ts");
      writeFileSync(
        fixture,
        `
import { processRuntime } from ${JSON.stringify(resolve("plugin/dispatch/lib/runtime/process.ts"))};
const calls: string[][] = [];
const runtime = processRuntime(
  { runtimeTimeoutMs: 8_000, workspaceTimeoutMs: 8_000 },
  async (argv) => {
    calls.push(argv);
    return { status: 0, stdout: "/proc/1\\t/\\n", stderr: "" };
  },
);
const readOnce = runtime.sessionsOnce?.();
if (readOnce === undefined) throw new Error("sessionsOnce missing");
const aborted = new AbortController();
aborted.abort();
const cancelled = await readOnce(
  { path: ${JSON.stringify(repoA)}, slug: "example-org/repo-a", defaultBranch: "main" },
  { keys: null, branchPattern: "", pullRequests: [] },
  aborted.signal,
);
const [a, b] = await Promise.all([
  readOnce(
    { path: ${JSON.stringify(repoA)}, slug: "example-org/repo-a", defaultBranch: "main" },
    { keys: null, branchPattern: "", pullRequests: [] },
  ),
  readOnce(
    { path: ${JSON.stringify(repoB)}, slug: "example-org/repo-b", defaultBranch: "main" },
    { keys: null, branchPattern: "", pullRequests: [] },
  ),
]);
console.log(JSON.stringify({
  cancelledOk: cancelled.ok,
  aOk: a.ok,
  bOk: b.ok,
  aCount: a.ok ? a.workspaces.length : 0,
  bCount: b.ok ? b.workspaces.length : 0,
  scanCalls: calls.filter((c) => c.length === 3).length,
}));
`,
      );
      const child = Bun.spawnSync([process.execPath, fixture], {
        cwd: root,
        env: { ...process.env, HOME: home },
      });
      expectSpawnExit(child, 0);
      expect(JSON.parse(child.stdout.toString().trim())).toEqual({
        cancelledOk: false,
        aOk: true,
        bOk: true,
        aCount: 1,
        bCount: 1,
        scanCalls: 1,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  90_000,
);
