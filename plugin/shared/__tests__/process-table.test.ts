import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { expect, test } from "bun:test";
import {
  parsePosixProcessTable,
  parseWindowsProcessTable,
  preciseLinuxIdentity,
  preciseLinuxSubtree,
  processTable,
  processTableSync,
  type ProcessRow,
} from "../process-table.ts";
import { identityPrecisionUnavailable } from "../process-uncertainty.ts";

test("POSIX snapshot preserves identity, group and command whitespace", () => {
  expect(
    parsePosixProcessTable(
      " 41 1 40 Mon Oct 19 12:34:56 2026 Sl bun /My Repo/pass.ts --prompt hello world\n",
    ),
  ).toEqual([
    {
      pid: 41,
      ppid: 1,
      pgid: 40,
      start: "Mon Oct 19 12:34:56 2026",
      stat: "Sl",
      args: "bun /My Repo/pass.ts --prompt hello world",
    },
  ]);
});

test("Windows snapshot accepts singleton and array with stable start identities", () => {
  const row = {
    ProcessId: 41,
    ParentProcessId: 1,
    CreationDate: "2026-10-19T12:34:56.1234567+00:00",
    CommandLine: '"C:\\Program Files\\bun.exe" C:\\Repo\\pass.ts',
  };
  const expected = [
    {
      pid: 41,
      ppid: 1,
      pgid: 0,
      start: row.CreationDate,
      stat: "R",
      args: row.CommandLine,
    },
  ];
  expect(parseWindowsProcessTable(JSON.stringify(row))).toEqual(expected);
  expect(parseWindowsProcessTable(JSON.stringify([row]))).toEqual(expected);
});

test("unreadable or incomplete snapshots cannot certify an empty tree", () => {
  for (const value of [
    "",
    "not-json",
    "null",
    "[]",
    '{"ProcessId":41,"ParentProcessId":1}',
  ]) {
    expect(parseWindowsProcessTable(value)).toBeNull();
  }
  expect(parsePosixProcessTable("unexpected output")).toBeNull();
});

test("Windows ignores the idle PID and retains parent zero and null command lines", () => {
  expect(
    parseWindowsProcessTable(
      JSON.stringify([
        {
          ProcessId: 4,
          ParentProcessId: 0,
          CreationDate: "2026-10-19",
          CommandLine: null,
        },
        {
          ProcessId: 0,
          ParentProcessId: 0,
          CreationDate: "2026-10-19",
          CommandLine: null,
        },
      ]),
    ),
  ).toEqual([
    { pid: 4, ppid: 0, pgid: 0, start: "2026-10-19", stat: "R", args: "" },
  ]);
});

test("host snapshot includes this process with a usable identity", async () => {
  const deadline = Date.now() + 20_000;
  let rows: ProcessRow[] | null = null;
  let own: ProcessRow | undefined;
  let attempts = 0;
  do {
    attempts++;
    rows = await processTable(
      Math.min(5, Math.max(0.001, (deadline - Date.now()) / 1000)),
    );
    own = rows?.find((row) => row.pid === process.pid);
    if (own?.start) break;
    await Bun.sleep(Math.min(100, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  expect(
    own?.start,
    `pid ${process.pid} had no usable identity after ${attempts} snapshots; last snapshot ${rows === null ? "unreadable" : `contained ${rows.length} rows`}`,
  ).toBeTruthy();
  expect(own?.ppid).toBe(process.ppid);
}, 30_000);

test.skipIf(process.platform !== "linux")(
  "Linux callers can add the kernel creation tick to ps's coarse identity",
  async () => {
    const own = (await processTable(5, undefined, true))?.find(
      (row) => row.pid === process.pid,
    );
    expect(
      own?.start === "" ||
        /\[linux-start:\d+\]$/.test(own?.start ?? "") ||
        /^\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(own?.start ?? ""),
    ).toBe(true);
  },
);

test.skipIf(process.platform !== "linux")(
  "Linux precise identities retain the portable identity when proc becomes unreadable",
  () => {
    const row: ProcessRow = {
      pid: 41,
      ppid: 1,
      pgid: 40,
      start: "Mon Oct 19 12:34:56 2026",
      stat: "S",
      args: "command",
    };
    expect(
      preciseLinuxIdentity(row, () => {
        throw new Error("gone");
      }).start,
    ).toBe(row.start);
  },
);

test.skipIf(process.platform !== "linux")(
  "Linux precise identities bind proc metadata to the process-table row",
  () => {
    const row: ProcessRow = {
      pid: 41,
      ppid: 1,
      pgid: 40,
      start: "Mon Oct 19 12:34:56 2026",
      stat: "S",
      args: "command",
    };
    const stat = ["S", "1", "40", ...Array(16).fill("0"), "1234"].join(" ");
    expect(preciseLinuxIdentity(row, () => `41 (command) ${stat}`).start).toBe(
      `${row.start} [linux-start:1234]`,
    );
    expect(
      preciseLinuxIdentity(
        row,
        () => `41 (command) S 2 40 ${Array(17).fill("0").join(" ")}`,
      ).start,
    ).toBe("");
  },
);

test("Linux precision changes in either direction remain unknown", () => {
  const coarse = "Mon Oct 19 12:34:56 2026";
  const precise = `${coarse} [linux-start:1234]`;
  expect(identityPrecisionUnavailable(coarse, precise)).toBe(true);
  expect(identityPrecisionUnavailable(precise, coarse)).toBe(true);
  expect(
    identityPrecisionUnavailable(precise, `${coarse} [linux-start:5678]`),
  ).toBe(false);
});

test("inaccessible identities preserve the pid without authorizing a kill", () => {
  expect(
    parseWindowsProcessTable(
      JSON.stringify({
        ProcessId: 4,
        ParentProcessId: 0,
        CreationDate: null,
        CommandLine: null,
      }),
    ),
  ).toEqual([{ pid: 4, ppid: 0, pgid: 0, start: "", stat: "R", args: "" }]);
});

test("Windows historical parent links never adopt children older than the current parent", () => {
  const rows = parseWindowsProcessTable(
    JSON.stringify([
      {
        ProcessId: 10,
        ParentProcessId: 1,
        CreationDate: "2026-10-19T12:00:00.0000000Z",
        CommandLine: "parent",
      },
      {
        ProcessId: 11,
        ParentProcessId: 10,
        CreationDate: "2026-10-19T11:00:00.0000000Z",
        CommandLine: "older unrelated child",
      },
      {
        ProcessId: 12,
        ParentProcessId: 10,
        CreationDate: "2026-10-19T12:00:00.0000000Z",
        CommandLine: "same instant child",
      },
      {
        ProcessId: 13,
        ParentProcessId: 10,
        CreationDate: null,
        CommandLine: null,
      },
    ]),
  );
  expect(rows?.find((r) => r.pid === 11)?.ppid).toBe(0);
  expect(rows?.find((r) => r.pid === 12)?.ppid).toBe(10);
  expect(rows?.find((r) => r.pid === 13)?.ppid).toBe(10);
});

test("a native probe excludes only its owned helper PID and retains a similarly named foreign process", () => {
  const dir = mkdtempSync(join(tmpdir(), "owned-probe-"));
  const marker = join(dir, "probe.pid");
  try {
    writeFakeProgram(
      join(dir, "powershell.exe"),
      `#!/usr/bin/env bun\nconst fs=require("node:fs");const pid=process.platform==="win32"?process.ppid:process.pid;fs.writeFileSync(${JSON.stringify(marker)},String(pid));process.stdout.write(JSON.stringify([pid,90000001].map(ProcessId=>({ProcessId,ParentProcessId:0,CreationDate:"2026-10-19T00:00:00.0000000Z",CommandLine:"powershell.exe identical-query"}))));\n`,
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `Object.defineProperty(process,"platform",{value:"win32"});const {processTable}=await import(${JSON.stringify(join(import.meta.dir, "../process-table.ts"))});const rows=await processTable();console.log(JSON.stringify({rows,probe:Number(require("node:fs").readFileSync(${JSON.stringify(marker)},"utf8"))}));`,
      ],
      {
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(result, 0);
    const parsed = JSON.parse(result.stdout.toString()) as {
      rows: ProcessRow[];
      probe: number;
    };
    expect(parsed.rows.some((row) => row.pid === parsed.probe)).toBe(false);
    expect(parsed.rows).toEqual([
      {
        pid: 90000001,
        ppid: 0,
        pgid: 0,
        start: "2026-10-19T00:00:00.0000000Z",
        stat: "R",
        args: "powershell.exe identical-query",
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test.skipIf(process.platform !== "linux")(
  "preciseLinuxSubtree reads /proc only for seed PIDs and their descendants",
  () => {
    const rows: ProcessRow[] = [
      { pid: 1, ppid: 0, pgid: 1, start: "s1", stat: "S", args: "init" },
      { pid: 10, ppid: 1, pgid: 10, start: "s10", stat: "S", args: "runner" },
      { pid: 11, ppid: 10, pgid: 10, start: "s11", stat: "S", args: "child" },
      { pid: 12, ppid: 11, pgid: 10, start: "s12", stat: "S", args: "grand" },
      {
        pid: 99,
        ppid: 1,
        pgid: 99,
        start: "s99",
        stat: "S",
        args: "unrelated",
      },
    ];
    const readPaths: string[] = [];
    const enriched = preciseLinuxSubtree(rows, [10], (path) => {
      readPaths.push(path);
      const pid = Number(/^\/proc\/(\d+)\/stat$/.exec(path)?.[1]);
      const row = rows.find((candidate) => candidate.pid === pid);
      if (!row) throw new Error(`unexpected ${path}`);
      return `${pid} (p) S ${row.ppid} ${row.pgid} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${pid * 100} 0 0`;
    });
    expect(readPaths).toEqual([
      "/proc/10/stat",
      "/proc/11/stat",
      "/proc/12/stat",
    ]);
    expect(enriched.find((row) => row.pid === 1)?.start).toBe("s1");
    expect(enriched.find((row) => row.pid === 99)?.start).toBe("s99");
    expect(enriched.find((row) => row.pid === 10)?.start).toBe(
      "s10 [linux-start:1000]",
    );
    expect(enriched.find((row) => row.pid === 12)?.start).toBe(
      "s12 [linux-start:1200]",
    );
  },
);

test.skipIf(process.platform === "win32")(
  "processTableSync ignores a decoy ps on PATH",
  () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-ps-path-"));
    const marker = join(dir, "hijacked");
    try {
      writeFakeProgram(
        join(dir, "ps"),
        `#!/bin/sh\necho hijacked > ${JSON.stringify(marker)}\nexit 1\n`,
      );
      const result = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `import { processTableSync } from ${JSON.stringify(join(import.meta.dir, "../process-table.ts"))};
const rows = processTableSync();
console.log(JSON.stringify({ hasSelf: Boolean(rows?.some((r) => r.pid === process.pid)) }));`,
        ],
        {
          env: {
            ...process.env,
            PATH: `${dir}${delimiter}${process.env.PATH}`,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expectSpawnExit(result, 0);
      const parsed = JSON.parse(result.stdout.toString()) as {
        hasSelf: boolean;
      };
      expect(parsed.hasSelf).toBe(true);
      expect(Bun.file(marker).size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "processTableSync rejects relative probe paths and force-kills a SIGTERM-ignoring probe",
  () => {
    expect(processTableSync(1, "ps")).toBeNull();
    const dir = mkdtempSync(join(tmpdir(), "jig-ps-stuck-"));
    const stuckPs = join(dir, "stuck-ps");
    try {
      writeFakeProgram(
        stuckPs,
        `#!${process.execPath}\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n`,
      );
      const started = Date.now();
      expect(processTableSync(0.2, stuckPs)).toBeNull();
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
