import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { afterApproval, approvalsIn } from "./first-run-host.ts";

const LEASE = join(
  import.meta.dir,
  "../../packages/dispatcher/src/host/lease.ts",
);

test("an approval ends the wait for it, and no other pause of the dispatcher", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "jig-after-approval-"));
  try {
    writeFileSync(
      join(cwd, "preload.js"),
      `globalThis.setTimeout = ${afterApproval(cwd)};`,
    );
    // Both begin to wait before the approval is there, the Hub's retry first.
    writeFileSync(
      join(cwd, "waits.ts"),
      `import { appendFileSync } from "node:fs";
import { pause } from ${JSON.stringify(LEASE)};
const { signal } = new AbortController();
async function untilAnswered() { await pause(5_000, signal); return "the Hub's retry"; }
async function approved() { await pause(5_000, signal); return "the approval"; }
const began = performance.now();
const waits = [untilAnswered(), approved()];
appendFileSync(${JSON.stringify(approvalsIn(cwd))}, ".");
const first = await Promise.race(waits);
console.log(first, performance.now() - began < 4_000 ? "at once" : "late");
process.exit();
`,
    );
    const child = Bun.spawn(
      [process.execPath, "--preload", "./preload.js", "waits.ts"],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expectSpawnExit({ exitCode: await child.exited, stdout, stderr }, 0);
    expect(stdout.trim()).toBe("the approval at once");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);
