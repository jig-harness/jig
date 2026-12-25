import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  scanWindowsPassTasks,
  stopWindowsPassTasks,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/pass-windows-tasks.ts";
import { windowsPassTree } from "../../../packages/harness/src/skills/drive-pr/lib/driver-observation.ts";
import type { ProcessRow } from "../../../plugin/shared/process-table.ts";

const row = (
  pid: number,
  ppid: number,
  start: string,
  args = "helper --flag",
): ProcessRow => ({ pid, ppid, pgid: 0, start, stat: "R", args });

const pass = { token: "", pgid: 100, start: undefined };

describe("Windows pass task witness", () => {
  it("reports the observed identities still running and drops dead or reused pids", async () => {
    const rows = [
      row(100, 1, "2026-01-01T00:00:01.0000000Z", "bun pass.ts"),
      row(101, 100, "2026-01-01T00:00:02.0000000Z", "sh -c helper"),
      row(102, 1, "2026-01-01T00:00:03.0000000Z", "other"),
    ];
    const result = await scanWindowsPassTasks(pass, {
      observation: () => ({
        complete: true,
        reason: "",
        targets: [
          { pid: 100, start: "2026-01-01T00:00:01.0000000Z" },
          { pid: 101, start: "2026-01-01T00:00:02.0000000Z" },
          // Same pid, a different creation time: a reused pid is not ours.
          { pid: 102, start: "2026-01-01T00:00:09.0000000Z" },
          { pid: 103, start: "2026-01-01T00:00:04.0000000Z" },
        ],
      }),
      table: async () => rows,
    });
    if (!("tasks" in result)) throw new Error(result.unknown);
    expect(result.tasks).toEqual([
      {
        pid: 100,
        command: "bun",
        pgrp: null,
        start: "2026-01-01T00:00:01.0000000Z",
      },
      {
        pid: 101,
        command: "sh",
        pgrp: null,
        start: "2026-01-01T00:00:02.0000000Z",
      },
    ]);
  });

  it("fails closed when the pass observation is absent or incomplete", async () => {
    const missing = await scanWindowsPassTasks(pass, {
      observation: () => null,
    });
    expect(missing).toEqual({
      unknown: "the pass's process tree was not observed while it ran",
    });
    const incomplete = await scanWindowsPassTasks(pass, {
      observation: () => ({
        complete: false,
        reason: "the pass's process tree was not captured while it ran",
        targets: [],
      }),
    });
    expect(incomplete).toEqual({
      unknown: "the pass's process tree was not captured while it ran",
    });
  });

  it("fails closed when the process table or an identity cannot be read", async () => {
    expect(
      await scanWindowsPassTasks(pass, {
        observation: () => ({
          complete: true,
          reason: "",
          targets: [{ pid: 101, start: "2026-01-01T00:00:02.0000000Z" }],
        }),
        table: async () => null,
      }),
    ).toEqual({
      unknown:
        "the process table could not be read to look for the pass's processes",
    });
    expect(
      await scanWindowsPassTasks(pass, {
        observation: () => ({
          complete: true,
          reason: "",
          targets: [{ pid: 101, start: "2026-01-01T00:00:02.0000000Z" }],
        }),
        table: async () => [row(101, 1, "")],
      }),
    ).toEqual({
      unknown: "process 101 could not be identified in the process table",
    });
  });

  it("stops the tasks by identity and witnesses them gone, else reports why", async () => {
    const killed: number[] = [];
    let live = true;
    const table = async () =>
      live ? [row(101, 1, "2026-01-01T00:00:02.0000000Z", "sh helper")] : [];
    const stopped = await stopWindowsPassTasks(
      [
        {
          pid: 101,
          command: "sh",
          pgrp: null,
          start: "2026-01-01T00:00:02.0000000Z",
        },
      ],
      {
        table,
        kill: (pid) => {
          killed.push(pid);
          live = false;
        },
        timeoutMs: 500,
        pause: async () => {
          /* no wait in this witness test */
        },
      },
    );
    expect(stopped).toBeNull();
    expect(killed).toEqual([101]);
    const left = await stopWindowsPassTasks(
      [
        {
          pid: 101,
          command: "sh",
          pgrp: null,
          start: "2026-01-01T00:00:02.0000000Z",
        },
      ],
      {
        table: async () => [row(101, 1, "2026-01-01T00:00:02.0000000Z")],
        kill: () => {
          /* leave the task running to time out */
        },
        timeoutMs: 50,
        pause: async () => {
          /* no wait in this witness test */
        },
      },
    );
    expect(left).toBe("they could not be witnessed gone after termination");
  });

  it("captures a child of an exited root by its retained parent pid within the pass window", () => {
    const rows = [
      // Root 100 has exited; Windows keeps ppid 100 on its child.
      row(101, 100, "2026-01-01T00:00:02.000Z", "sh -c sleep 60"),
      // An unrelated process whose parent pid is 100 but created long after.
      row(102, 100, "2026-01-01T01:00:02.000Z", "other"),
    ];
    const found = windowsPassTree(
      rows,
      100,
      new Map(),
      Date.parse("2026-01-01T00:00:00.000Z"),
      Date.parse("2026-01-01T00:00:10.000Z"),
    );
    expect(found?.map((r) => r.pid)).toEqual([101]);
  });

  it("withholds the tree when a candidate's creation identity is unreadable", () => {
    const rows = [row(101, 100, "", "sh -c sleep 60")];
    expect(
      windowsPassTree(
        rows,
        100,
        new Map(),
        Date.parse("2026-01-01T00:00:00.000Z"),
        Date.parse("2026-01-01T00:00:10.000Z"),
      ),
    ).toBeNull();
  });
});

it("fails closed on Windows in the held-pass scan instead of reporting it clear", () => {
  const dir = mkdtempSync(join(tmpdir(), "windows-pass-scan-"));
  try {
    const script = join(dir, "probe.ts");
    const scripts = join(
      import.meta.dir,
      "../../../packages/harness/src/skills/drive-pr/lib/driver",
    );
    writeFileSync(
      script,
      [
        'Object.defineProperty(process, "platform", { value: "win32" });',
        `const held = await import(${JSON.stringify(join(scripts, "held-pass-tasks.ts"))});`,
        "const unreachable = await held.stopHeldPassTasks({ token: '', pgid: 1, start: undefined }, 'conflict-resolve');",
        "console.log(JSON.stringify({ unreachable }));",
      ].join("\n"),
    );
    const probe = Bun.spawnSync([process.execPath, script], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expectSpawnExit(
      {
        exitCode: probe.exitCode,
        stdout: probe.stdout.toString(),
        stderr: probe.stderr.toString(),
      },
      0,
    );
    expect(
      JSON.parse(probe.stdout.toString().trim().split("\n").at(-1) ?? ""),
    ).toEqual({
      unreachable: "the pass's process tree was not observed while it ran",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);
