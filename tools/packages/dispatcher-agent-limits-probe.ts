// Runs only in the throwaway systemd unit created by dispatcher-agent-limits.test.ts.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Order,
  startHarness,
} from "../../packages/dispatcher/src/host/harness.ts";
import {
  type AgentLimits,
  limitAgents,
  openGroup,
} from "../../packages/dispatcher/src/host/process.ts";
import { startAgent } from "../../packages/harness/src/agent.ts";
import { newMark } from "../../packages/harness/src/marked.ts";

/** Each agent goes on after its greedy child, and leaves one that detached. */
const AGENTS: Readonly<Record<string, string>> = {
  memory: "python3 -c 'block = bytearray(160 * 1024 * 1024)'; echo child $?",
  tasks:
    'python3 -c \'import subprocess as s\nfor i in range(40): s.Popen(["sleep", "30"])\' 2>/dev/null; echo child $?',
};
/** One limit at a time, so that neither needs the other's controller. */
const SET: Readonly<Record<string, AgentLimits>> = {
  memory: { memoryMiB: 64 },
  tasks: { tasks: 24 },
  blocked: { memoryMiB: 64, tasks: 24 },
  // More than the kernel takes, so the limit itself cannot be written.
  refused: { tasks: 1 << 23 },
};
const DETACHED = "setsid sleep 60 >/dev/null 2>&1 &\n";

async function fakeHarness(resource: string, marker: string) {
  const group = process.env.JIG_ATTEMPT_AGENT_GROUP;
  const agent = startAgent({
    program: "/bin/sh",
    args: [
      "-c",
      `${DETACHED}cat /proc/self/cgroup; ${AGENTS[resource] ?? "echo child 0"}`,
    ],
    cwd: process.cwd(),
    env: { PATH: "/usr/bin:/bin" },
    mark: newMark(),
    ...(group === undefined ? {} : { controlGroup: group }),
    started: () => true,
    input: "",
  });
  const { code, stdout } = await agent.ended;
  writeFileSync(marker, `${stdout}agent ${code}\n`);
}

async function probe(resource: string) {
  const clock = { now: Date.now, sleep: Bun.sleep };
  const scratch = mkdtempSync(join(tmpdir(), "jig-agent-limit-"));
  const logged: string[] = [];
  // A second process in the unit's group keeps it from passing limits on.
  const blocker =
    resource === "blocked" ? Bun.spawn(["sleep", "60"]) : undefined;
  try {
    limitAgents(SET[resource], (event) => logged.push(event));
    const isLimited = resource === "memory" || resource === "tasks";
    const said =
      resource === "blocked"
        ? ["agent-limits-unavailable"]
        : resource === "refused"
          ? ["agent-limits-unavailable", "agent-limits"]
          : ["agent-limits"];
    assert.deepEqual(logged, said);
    const neighbor = openGroup("neighbor");
    const group = openGroup("probe");
    assert(neighbor && group);
    assert.equal(group.agentPath !== undefined, isLimited);
    const marker = join(scratch, "marker");
    const program = join(scratch, "harness");
    writeFileSync(
      program,
      `#!/bin/sh\nread -r order\nexec "${process.execPath}" "${import.meta.path}" "${resource}" "${marker}"\n`,
    );
    chmodSync(program, 0o700);
    const release = { program, manifestDigest: "", packageDigest: "" };
    const session = await startHarness(release, scratch, {}, { group, clock });
    const order = { kind: "pickup.execute", payload: {} } as Order;
    const answer = await session.run(order, () =>
      assert.fail("Unexpected evidence refresh"),
    );
    await session.end();
    const left = readFileSync(marker, "utf8");
    assert.match(left, /agent 0$/m, "the agent outlives its greedy child");
    if (isLimited) {
      assert.match(left, /\/probe\/agent$/m);
      assert.equal(
        answer.kind === "refused" && answer.code,
        `agent-${resource}-limit`,
      );
    } else assert.equal(answer.kind, "ended");
    if (resource === "memory") assert.match(left, /child 137$/m);
    const own = readFileSync("/proc/self/cgroup", "utf8").trim().slice(3);
    const root = join("/sys/fs/cgroup", own.replace(/\/dispatcher$/, ""));
    assert(!existsSync(join(root, "probe")), "nothing of the attempt is left");
    assert(existsSync(join(root, "neighbor")), "another attempt stays");
    await neighbor.clear(clock);
    console.log(`${resource}: cleared`);
  } finally {
    blocker?.kill();
    rmSync(scratch, { recursive: true, force: true });
  }
}

const [, , resource = "", marker] = process.argv;
await (marker === undefined ? probe(resource) : fakeHarness(resource, marker));
