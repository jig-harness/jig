// Runs inside a throwaway dispatcher unit, or as the handshake peer it starts.
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { startHarness } from "../../packages/dispatcher/src/host/harness.ts";
import {
  type AgentLimits,
  type Group,
  limitAgents,
  openGroup,
} from "../../packages/dispatcher/src/host/process.ts";

const clock = { now: Date.now, sleep: Bun.sleep };
const digest = `sha256:${"f".repeat(64)}`;
const ownGroup = () =>
  join(
    "/sys/fs/cgroup",
    readFileSync("/proc/self/cgroup", "utf8").trim().slice(3),
  );
const value = (at: string, file: string) =>
  readFileSync(join(at, file), "utf8").trim();

async function handshake(group: Group, scratch: string) {
  const program = join(scratch, "harness");
  writeFileSync(
    program,
    `#!/bin/sh\nexec "${process.execPath}" "${import.meta.path}" handshake\n`,
  );
  chmodSync(program, 0o700);
  const started = performance.now();
  const session = await startHarness(
    { program, packageDigest: digest, manifestDigest: digest },
    scratch,
    {},
    { group, clock },
  );
  try {
    assert.equal(await session.handshake("pickup"), undefined);
    return performance.now() - started;
  } finally {
    await session.end();
  }
}

async function reply() {
  for await (const line of console) {
    const { id } = JSON.parse(line);
    console.log(
      JSON.stringify({
        kind: "harness.handshake",
        v: 1,
        id: "a".repeat(32),
        replyTo: id,
        payload: {
          harnessDigest: digest,
          protocolVersion: 1,
          supportedWorkflows: ["pickup"],
          ready: true,
        },
      }),
    );
    return;
  }
}

function withoutCpu() {
  const unit = ownGroup();
  const inner = join(unit, "without-cpu");
  mkdirSync(inner);
  writeFileSync(join(inner, "cgroup.procs"), String(process.pid));
  writeFileSync(join(unit, "cgroup.subtree_control"), "+memory");
  assert.doesNotMatch(value(inner, "cgroup.controllers"), /\bcpu\b/);
}

const usage = (at: string) =>
  Number(/^usage_usec (\d+)$/m.exec(value(at, "cpu.stat"))?.[1]);

async function underLoad(
  group: Group,
  neighbor: Group,
  at: string,
  workers: number,
  peer?: string,
) {
  const children = Array.from({ length: workers }, () =>
    Bun.spawn(group.within("/usr/bin/yes", []), {
      stdout: "ignore",
      stderr: "inherit",
    }),
  );
  const scratch = mkdtempSync(join(tmpdir(), "jig-cpu-probe-"));
  try {
    const started = performance.now();
    while (
      value(at, "cgroup.procs").split("\n").filter(Boolean).length < workers
    ) {
      assert(performance.now() - started < 1_500, "busy workers did not start");
      await Bun.sleep(10);
    }
    const before = usage(at);
    const measured = performance.now();
    const [handshakeMs, peerMs] = await Promise.all([
      handshake(neighbor, scratch),
      (async () => {
        if (!peer) return undefined;
        const start = performance.now();
        const response = await fetch(peer, {
          signal: AbortSignal.timeout(10_000),
        });
        assert.equal(await response.text(), "ready");
        return performance.now() - start;
      })(),
      Bun.sleep(1_000),
    ]);
    const cores =
      (usage(at) - before) / ((performance.now() - measured) * 1_000);
    return { cores, handshakeMs, peerMs };
  } finally {
    for (const child of children) child.kill();
    await Promise.all(children.map((child) => child.exited));
    rmSync(scratch, { recursive: true, force: true });
  }
}

function checkSettings(
  mode: string,
  dispatcher: string,
  attempt: string,
  neighbor: string,
  logged: readonly string[],
): boolean {
  switch (mode) {
    case "missing": {
      const unavailable = logged.filter((line) =>
        line.startsWith("agent-limits-unavailable "),
      );
      assert.equal(unavailable.length, 1);
      assert.match(unavailable[0] ?? "", /\bcpu\b/i);
      assert.equal(
        value(join(attempt, "agent"), "memory.max"),
        String(64 * 1024 * 1024),
      );
      return true;
    }
    case "weights": {
      const weight = value(attempt, "cpu.weight");
      assert(Number(weight) < Number(value(dispatcher, "cpu.weight")));
      assert.equal(weight, value(neighbor, "cpu.weight"));
      assert.equal(value(attempt, "cpu.max"), "max 100000");
      return true;
    }
    case "cap":
      assert.equal(value(attempt, "cpu.max"), "50000 100000");
      return true;
    default:
      return false;
  }
}

const limitsFor: Readonly<Record<string, AgentLimits>> = {
  missing: { memoryMiB: 64, cpuCores: 0.5 },
  cap: { cpuCores: 0.5 },
  bandwidth: { cpuCores: 0.5 },
  "cap-run": { cpuCores: 2 },
};

async function probe(mode: string, peer?: string) {
  if (mode === "missing") withoutCpu();
  const logged: string[] = [];
  if (mode !== "baseline")
    limitAgents(limitsFor[mode], (event, details) =>
      logged.push(`${event} ${JSON.stringify(details)}`),
    );
  const group = openGroup("busy");
  const neighbor = openGroup("neighbor");
  assert(group && neighbor);
  const own = ownGroup();
  const root = own.endsWith("/dispatcher") ? join(own, "..") : own;
  const at = join(root, "busy");
  try {
    if (checkSettings(mode, own, at, join(root, "neighbor"), logged)) return;
    const workers = mode === "bandwidth" ? 2 : availableParallelism();
    const results = await underLoad(group, neighbor, at, workers, peer);
    const report = JSON.stringify({ mode, workers, ...results });
    assert(results.handshakeMs < 2_000, report);
    if (mode === "bandwidth") assert(results.cores <= 0.65, report);
    if (mode === "cap-run") {
      // Run this proof where the host has at least two cores free. CI only
      // asserts the ceiling, since a quota does not reserve processor time.
      assert(results.cores >= 1.8 && results.cores <= 2.2, report);
    }
    if (mode !== "bandwidth") console.log(report);
  } finally {
    await group.clear(clock);
    await neighbor.clear(clock);
  }
}

const [, , mode = "", peer] = process.argv;
await (mode === "handshake" ? reply() : probe(mode, peer));
