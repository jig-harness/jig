/**
 * A repair pass is spawned behind the same `beforePass` checkpoint as a
 * review pass, so a takeover claim read there (exit `20`) ends the drive
 * before the repair pass starts beside the successor.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { runRepairPass } from "../../../packages/harness/src/skills/drive-pr/lib/driver/repair.ts";
import { TAKEN_OVER_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/driver/settings.ts";

describe("the repair pass's pre-spawn checkpoint", () => {
  it("asks for the claim check and spawns nothing once it reports a takeover", async () => {
    const marker = join(mkdtempSync(join(tmpdir(), "repair-claim-")), "ran");
    const asked: Array<{ beforePass?: boolean } | undefined> = [];
    const dispatch = await runRepairPass(
      [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`,
      ],
      [],
      "ci-repair",
      "gates",
      async (opts) => {
        asked.push(opts);
        return opts?.beforePass === true ? TAKEN_OVER_EXIT : "clear";
      },
    );
    expect(asked).toEqual([{ beforePass: true }]);
    expect(dispatch).toEqual({
      dispatched: false,
      resumed: false,
      code: TAKEN_OVER_EXIT,
    });
    expect(existsSync(marker)).toBe(false);
  });

  it.skipIf(
    skipsOnWindows(
      "file-system",
      "the probe fails the shim install through a missing POSIX TMPDIR; Windows resolves its temp folder from TEMP and TMP",
    ),
  )(
    "reports dispatched: false and writes the shim refusal to stderr when pass-guard installation fails",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "repair-shim-refusal-"));
      // The repair pass resolves this clone's state directory before it
      // prepares the pass, so the probe runs inside a clone of its own.
      expectSpawnExit(
        Bun.spawnSync(["git", "init", "-q"], { cwd: dir, stderr: "pipe" }),
        0,
        "git init for the repair probe",
      );
      const marker = join(dir, "ran");
      const missingTmp = join(dir, "missing-tmp");
      const repairModule = pathToFileURL(
        join(
          import.meta.dir,
          "../../../packages/harness/src/skills/drive-pr/lib/driver/repair.ts",
        ),
      ).href;
      const probe = `
const { runRepairPass } = await import(${JSON.stringify(repairModule)});
const result = await runRepairPass(
  [process.execPath, "-e", ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`)}],
  [],
  "conflict-resolve",
  "main",
  async () => "clear",
);
console.log(JSON.stringify(result));
`;
      const r = Bun.spawnSync([process.execPath, "-e", probe], {
        cwd: dir,
        env: { ...process.env, TMPDIR: missingTmp },
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(r, 0, "repair shim refusal probe");
      const parsed = JSON.parse(r.stdout.toString("utf8").trim()) as {
        dispatched: boolean;
        resumed?: boolean;
        code?: number;
      };
      expect(parsed).toEqual({ dispatched: false, resumed: false, code: 1 });
      expect(r.stderr.toString("utf8")).toContain("refusing to spawn the pass");
      expect(r.stderr.toString("utf8")).toContain(
        "a pass cannot run with the process-boundary guard disarmed",
      );
      expect(existsSync(marker)).toBe(false);
    },
  );
});
