/**
 * The process runtime judges the processes Orca's own hosts own by Orca's row
 * for the workspace, and every other process as it always has.
 */
import { expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { ProcessRow } from "../../shared/process-table.ts";
import { isOrcaHost, orcaOwned } from "../lib/runtime/process-orca.ts";

const row = (pid: number, ppid: number, args: string): ProcessRow => ({
  pid,
  ppid,
  pgid: pid,
  start: "",
  stat: "S",
  args,
});

const DAEMON =
  "/home/u/.config/orca/orcad-artifacts/linux-x64-glibc/runtimes/node-22/bin/node --max-semi-space-size=4 /home/u/.config/orca/orcad-artifacts/linux-x64-glibc/0.1.0+e4d5/daemon-entry.js --socket /run/s";
const PROVIDER =
  "/home/u/.config/orca/orcad-artifacts/linux-x64-glibc/0.1.0+e4d5/bin/orca-provider-exec --cli-input-fd7 session -- /home/u/bin/claude";

it("recognises Orca's hosts by the program or script they run", () => {
  expect(isOrcaHost(DAEMON)).toBe(true);
  expect(isOrcaHost(PROVIDER)).toBe(true);
  expect(
    isOrcaHost(
      "/home/u/.config/orca/orcad-artifacts/x/orcad-server.js --bind 1",
    ),
  ).toBe(true);
  expect(isOrcaHost("/bin/sh /opt/orca/bin/orca-provider-exec 3")).toBe(true);
  expect(isOrcaHost("/usr/bin/zsh -l")).toBe(false);
  expect(isOrcaHost("node app.js --note orcad-artifacts/")).toBe(false);
  expect(
    isOrcaHost("git -C /home/u/.config/orca/orcad-artifacts/x status"),
  ).toBe(false);
  expect(isOrcaHost("")).toBe(false);
});

it("finds the processes that are, or descend from, an Orca host", () => {
  const rows = [
    row(1, 0, "/sbin/init"),
    row(10, 1, DAEMON),
    row(11, 10, "/usr/bin/zsh -l"),
    row(12, 11, "sleep 5"),
    row(20, 1, PROVIDER),
    row(21, 20, "/home/u/bin/claude"),
    row(22, 21, "turbo daemon"),
    row(30, 1, "/usr/bin/zsh -l"),
    row(40, 41, "loop a"),
    row(41, 40, "loop b"),
  ];
  const inTree = new Set([10, 11, 12, 21, 22, 30, 40]);
  expect(orcaOwned(rows, [10, 11, 12, 22, 30, 40, 99], inTree)).toEqual(
    new Set([10, 11, 12, 22]),
  );
});

it("leaves a process an Orca session of another workspace started here to the scan", () => {
  const rows = [
    row(1, 0, "/sbin/init"),
    row(20, 1, PROVIDER),
    row(21, 20, "/home/u/bin/claude"),
    row(22, 21, "bun run gates"),
  ];
  // The session's provider and agent work in another tree; only its child is here.
  expect(orcaOwned(rows, [22], new Set([22]))).toEqual(new Set());
  expect(orcaOwned(rows, [22], new Set([21, 22]))).toEqual(new Set([22]));
});

const FIXTURE = (root: string, tree: string, repo: string) => `
import { processRuntime, localProbe } from ${JSON.stringify(resolve(import.meta.dir, "../lib/runtime/process.ts"))};
const tree = ${JSON.stringify(tree)};
const art = ${JSON.stringify(join(root, "orca", "orcad-artifacts", "v"))};
const kept: { kill(): void }[] = [];
async function started(argv: string[]): Promise<{ pid: number }> {
  const child = Bun.spawn(argv, { cwd: ${JSON.stringify(root)}, stdout: "pipe", stderr: "ignore" });
  kept.push(child);
  const reader = child.stdout.getReader();
  const first = await reader.read();
  const pid = Number(new TextDecoder().decode(first.value).trim());
  kept.push({ kill: () => { try { process.kill(pid); } catch {} } });
  return { pid };
}
const daemon = await started([process.execPath, art + "/daemon-entry.js"]);
const provider = await started(["sh", art + "/orca-provider-exec", tree]);
const plain = await started(["sh", "-c", "cd " + tree + "; sleep 600 & echo $!; wait"]);
const row = (extra: object) => ({ path: tree, isArchived: false, unverifiableTerminalCount: 0, agents: [], ...extra });
const whole = (...rows: object[]) => ({ worktrees: rows, truncated: false, hostScope: { omittedHostIds: [] } });
async function seen(pid: number, listing: () => Promise<Record<string, unknown> | string>) {
  let calls = 0;
  const probe = localProbe(5);
  const runtime = processRuntime(
    { runtimeTimeoutMs: 8_000, workspaceTimeoutMs: 8_000 },
    (argv, cwd, timeout) => argv[0] === "sh" && argv[1] === "-c" && String(argv[2]).includes("find /proc")
      ? Promise.resolve({ status: 0, stdout: "/proc/" + pid + "\\t" + tree + "\\n", stderr: "" })
      : probe(argv, cwd, timeout),
    async () => { calls++; return listing(); },
  );
  const listed = await runtime.sessions(
    { path: ${JSON.stringify(repo)}, slug: "example-org/example-repo", defaultBranch: "main" },
    { keys: null, branchPattern: "", pullRequests: [] },
  );
  if (!listed.ok) throw new Error(listed.reason);
  const w = listed.workspaces.find((x) => x.path === tree);
  if (w === undefined) throw new Error("the fixture's workspace was not listed");
  return { count: w.unverifiableTerminals, reason: w.unverifiableReason ?? null, agents: w.agents, calls };
}
const out: Record<string, unknown> = {};
try {
  out.daemonIdle = await seen(daemon.pid, async () => whole(row({})));
  out.providerIdle = await seen(provider.pid, async () => whole(row({})));
  out.plain = await seen(plain.pid, async () => whole(row({})));
  out.failed = await seen(daemon.pid, async () => "orca worktree ps failed (exit 1)");
  out.noRow = await seen(daemon.pid, async () => whole(row({ path: "/elsewhere" })));
  out.cut = await seen(daemon.pid, async () => ({ ...whole(row({})), truncated: true, totalCount: 9 }));
  out.several = await seen(daemon.pid, async () => whole(row({}), row({})));
  out.working = await seen(daemon.pid, async () =>
    whole(row({ agents: [{ paneKey: "t:1", state: "working", agentType: "claude" }] })));
  out.oneTerminal = await seen(daemon.pid, async () => whole(row({ unverifiableTerminalCount: 1 })));
  out.badAgent = await seen(daemon.pid, async () => whole(row({ agents: [{ paneKey: "t:1" }] })));
} finally {
  for (const k of kept) k.kill();
}
console.log(JSON.stringify(out));
`;

it.skipIf(process.platform !== "linux")(
  "judges Orca-owned processes by Orca's row, and counts the rest as before",
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "process-orca-")));
    try {
      const home = join(root, "home");
      const repo = join(root, "repo");
      const tree = join(root, "wt");
      mkdirSync(home, { recursive: true });
      mkdirSync(repo, { recursive: true });
      const git = (...argv: string[]) =>
        expectSpawnExit(
          Bun.spawnSync(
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
          ),
          0,
        );
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "fixture");
      git("worktree", "add", "-q", "-b", "feature", tree);
      const artifacts = join(root, "orca", "orcad-artifacts", "v");
      mkdirSync(artifacts, { recursive: true });
      // The terminal host: a shell-like child works in the tree.
      writeFileSync(
        join(artifacts, "daemon-entry.js"),
        `const c = Bun.spawn(["sleep", "600"], { cwd: ${JSON.stringify(tree)} });
console.log(c.pid);
setInterval(() => {}, 1000);
`,
      );
      // The chat-session provider: its agent's helper works in the tree.
      writeFileSync(
        join(artifacts, "orca-provider-exec"),
        'cd "$1"; sleep 600 & echo $!; wait\n',
      );
      const fixture = join(root, "fixture.ts");
      writeFileSync(fixture, FIXTURE(root, tree, repo));
      const child = Bun.spawnSync([process.execPath, fixture], {
        cwd: root,
        env: { ...process.env, HOME: home },
      });
      expectSpawnExit(child, 0);
      const seen = JSON.parse(child.stdout.toString().trim());
      expect(seen.daemonIdle).toMatchObject({
        count: 0,
        reason: null,
        calls: 1,
      });
      expect(seen.providerIdle).toMatchObject({ count: 0, reason: null });
      expect(seen.plain).toMatchObject({ count: 1, calls: 0 });
      expect(seen.failed).toMatchObject({
        count: 1,
        reason: expect.stringContaining("orca worktree ps failed"),
      });
      expect(seen.noRow).toMatchObject({
        count: 1,
        reason: expect.stringContaining("no row"),
      });
      expect(seen.cut).toMatchObject({
        count: 1,
        reason: expect.stringContaining("orca worktree ps"),
      });
      expect(seen.several).toMatchObject({
        count: 1,
        reason: expect.stringContaining("2 rows"),
      });
      expect(seen.working).toMatchObject({
        count: 0,
        agents: [{ id: "t:1", state: "working", agentType: "claude" }],
      });
      expect(seen.oneTerminal.count).toBe(1);
      expect(seen.badAgent.count).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  90_000,
);
