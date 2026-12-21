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
import { dirname, join } from "node:path";
import {
  type Order,
  startHarness,
} from "../../packages/dispatcher/src/host/harness.ts";
import {
  configureGroups,
  openGroup,
} from "../../packages/dispatcher/src/host/process.ts";
import { startAgent } from "../../packages/harness/src/agent.ts";
import { newMark } from "../../packages/harness/src/marked.ts";

async function fakeHarness(resource: string, marker: string) {
  const agent = startAgent({
    program: "/bin/sh",
    args: [
      "-c",
      resource === "memory"
        ? "exec python3 -c 'block = bytearray(96 * 1024 * 1024)'"
        : "for i in $(seq 1 16); do sleep 30 & done; wait",
    ],
    cwd: process.cwd(),
    env: { PATH: "/usr/bin:/bin" },
    mark: newMark(),
    controlGroup: process.env.JIG_ATTEMPT_AGENT_GROUP,
    input: "",
  });
  const result = await agent.ended;
  assert.equal(result.cleanupConfirmed, true);
  writeFileSync(marker, "cleaned");
}

async function probe(resource: string) {
  const clock = { now: Date.now, sleep: Bun.sleep };
  const scratch = mkdtempSync(join(tmpdir(), "jig-agent-limit-"));
  try {
    configureGroups({ memoryBytes: 32 * 1024 * 1024, tasks: 12 });
    const neighbor = openGroup("neighbor");
    const group = openGroup("probe");
    assert(neighbor && group);
    const read = (file: string) =>
      readFileSync(join(group.agentPath, file), "utf8").trim();
    assert.equal(read("memory.max"), String(32 * 1024 * 1024));
    assert.equal(read("memory.swap.max"), "0");
    assert.equal(read("pids.max"), "12");
    const marker = join(scratch, "cleaned");
    const program = join(scratch, "harness");
    writeFileSync(
      program,
      `#!/bin/sh
read -r order
exec "${process.execPath}" "${import.meta.path}" "${resource}" "${marker}"
`,
    );
    chmodSync(program, 0o700);
    const release = { program, manifestDigest: "", packageDigest: "" };
    const session = await startHarness(release, scratch, {}, { group, clock });
    const order = { kind: "pickup.execute", payload: {} } as Order;
    try {
      const answer = await session.run(order, () => {
        assert.fail("Unexpected evidence refresh");
      });
      assert.equal(answer.kind, "refused");
      assert.equal(answer.code, `agent-${resource}-limit`);
    } finally {
      await session.end();
    }
    assert.equal(readFileSync(marker, "utf8"), "cleaned");
    assert(
      !existsSync(dirname(group.agentPath)),
      "the attempt's cgroups must be gone",
    );
    assert(
      existsSync(neighbor.agentPath),
      "another attempt's cgroups must stay",
    );
    await neighbor.clear(clock);
    console.log(`${resource}: cleared`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const [, , resource, marker] = process.argv;
assert(resource === "memory" || resource === "tasks");
await (marker === undefined ? probe(resource) : fakeHarness(resource, marker));
