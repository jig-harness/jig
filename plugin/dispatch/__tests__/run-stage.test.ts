/**
 * run-stage.ts: clean grouped stage exits avoid `ps -A` polling via
 * `kill(-pgid, 0)` ESRCH, and `watchOwner` stops a running stage when its
 * wrapper dies without polling `ps -A` every second.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";

describe.skipIf(process.platform === "win32")(
  "runStage process polling",
  () => {
    it("avoids ps -A completely on clean grouped stage exits", () => {
      const dir = mkdtempSync(join(tmpdir(), "jig-run-stage-nops-"));
      try {
        const psLog = join(dir, "ps.log");
        const realPs = Bun.which("ps") ?? "/bin/ps";
        writeFakeProgram(
          join(dir, "ps"),
          `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(psLog)}
exec ${JSON.stringify(realPs)} "$@"
`,
        );
        const child = Bun.spawnSync(
          [
            process.execPath,
            "-e",
            `
import { runStage } from ${JSON.stringify(resolve("plugin/dispatch/lib/run-stage.ts"))};
const ran = await runStage([process.execPath, "-e", "0"], process.cwd(), process.env as Record<string, string>, {
  keepOutput: true,
  deadlineSec: 30,
});
console.log(JSON.stringify({ code: ran.code, unconfirmed: ran.unconfirmed ?? false }));
`,
          ],
          {
            env: {
              ...process.env,
              PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        expectSpawnExit(child, 0);
        expect(JSON.parse(child.stdout.toString().trim())).toEqual({
          code: 0,
          unconfirmed: false,
        });
        const psCalls = existsSync(psLog)
          ? readFileSync(psLog, "utf8").trim().split("\n").filter(Boolean)
          : [];
        expect(psCalls).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("keeps a host stop as interrupted when the stopped stage outlives it past the deadline", async () => {
      const dir = mkdtempSync(join(tmpdir(), "jig-run-stage-host-stop-"));
      const marker = join(dir, "started");
      try {
        const wrapper = Bun.spawn(
          [
            process.execPath,
            "-e",
            `
import { runStage } from ${JSON.stringify(resolve("plugin/dispatch/lib/run-stage.ts"))};
const stage = ${JSON.stringify("require('node:fs').writeFileSync(process.env.MARKER, 'started'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);")};
const ran = await runStage(
  [process.execPath, "-e", stage],
  process.cwd(),
  { ...process.env, MARKER: ${JSON.stringify(marker)} },
  { keepOutput: true, deadlineSec: 1 },
);
console.log(JSON.stringify({
  interrupted: ran.interrupted === true,
  timedOut: ran.timedOut === true,
  signal: ran.signal,
}));
`,
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        const until = Date.now() + 10_000;
        while (!existsSync(marker) && Date.now() < until) await Bun.sleep(20);
        expect(existsSync(marker)).toBe(true);
        // A host stop begins during the deadline's grace: the deadline it
        // cancelled must not also record the pass as timed out.
        process.kill(wrapper.pid, "SIGTERM");
        const [stdout] = await Promise.all([
          new Response(wrapper.stdout).text(),
          wrapper.exited,
        ]);
        expect(JSON.parse(stdout.trim())).toEqual({
          interrupted: true,
          timedOut: false,
          signal: "SIGKILL",
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 60_000);
  },
);
