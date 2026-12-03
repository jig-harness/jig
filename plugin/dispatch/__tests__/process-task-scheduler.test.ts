/**
 * process-task-scheduler.ts: a run's Task Scheduler task carries its exact
 * command line, runs as the user who submitted it, in its logged-on session,
 * with no run-time limit, and a command line Task Scheduler would rewrite is
 * refused. Submitting and retiring a task run only on Windows
 * (process-runtime-windows.native.test.ts).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseWhoamiSid,
  scheduledTaskPath,
  scheduledTaskXml,
  taskPresenceCommand,
  windowsArgument,
  windowsCommandLine,
  writeScheduledTask,
} from "../lib/runtime/process-task-scheduler.ts";

/** One argument read from `line` at `start`, and where it ended. */
function readArgument(
  line: string,
  start: number,
): { arg: string; end: number } {
  let arg = "";
  let quoted = false;
  let i = start;
  while (i < line.length && (quoted || !/[ \t]/.test(line[i] as string))) {
    const slashes = (/^\\*/.exec(line.slice(i))?.[0] ?? "").length;
    i += slashes;
    if (line[i] === '"') {
      arg += "\\".repeat(Math.floor(slashes / 2));
      if (slashes % 2 === 1) arg += '"';
      else quoted = !quoted;
      i++;
    } else if (slashes > 0) arg += "\\".repeat(slashes);
    else arg += line[i++];
  }
  return { arg, end: i };
}

/**
 * How a Windows program splits its command line (the C runtime's rules,
 * which `CommandLineToArgvW` follows for every argument after the first):
 * the reference the quoting is checked against. Backslashes are literal
 * unless a quote follows them; then each pair is one backslash, and an odd
 * one makes the quote literal instead of opening or closing a quoted part.
 */
function splitCommandLine(line: string): string[] {
  const args: string[] = [];
  for (let i = 0; ; ) {
    while (line[i] === " " || line[i] === "\t") i++;
    if (i >= line.length) return args;
    const read = readArgument(line, i);
    args.push(read.arg);
    i = read.end;
  }
}

describe("windowsArgument", () => {
  test("leaves a plain argument alone and quotes one with a space, a quote or nothing in it", () => {
    expect(windowsArgument("process-entry")).toBe("process-entry");
    expect(windowsArgument("C:\\plugin\\run.ts")).toBe("C:\\plugin\\run.ts");
    expect(windowsArgument("")).toBe('""');
    expect(windowsArgument("C:\\Program Files\\bun.exe")).toBe(
      '"C:\\Program Files\\bun.exe"',
    );
    expect(windowsArgument('say "hi"')).toBe('"say \\"hi\\""');
    expect(windowsArgument("C:\\with space\\")).toBe('"C:\\with space\\\\"');
    expect(windowsArgument('a\\"b c')).toBe('"a\\\\\\"b c"');
  });

  test("every argument comes back as it went in", () => {
    const args = [
      "",
      "plain",
      "two words",
      'quote"inside',
      "trailing\\",
      "trailing space\\",
      "\\\\server\\share\\dir\\",
      'back\\"slash quote',
      "tab\there",
      '""',
      "\\",
      'end with quote"',
    ];
    expect(splitCommandLine(windowsCommandLine(args))).toEqual(args);
    for (const arg of args)
      expect(splitCommandLine(windowsArgument(arg))).toEqual([arg]);
  });
});

describe("scheduledTaskXml", () => {
  const task = {
    user: "S-1-5-21-1000-2000-3000-1001",
    argv: [
      "C:\\Program Files\\bun\\bun.exe",
      "--no-env-file",
      "--config=C:\\plugin\\dispatch\\bunfig.toml",
      "C:\\plugin\\dispatch\\run.ts",
      "process-entry",
      "\\\\.\\pipe\\jig-run-<1>&'x'",
      "2026-12-02T10-00-00-000Z-42-abcdef12",
      "C:\\Users\\Me Too\\.local\\state\\jig\\dispatch",
    ],
    workingDirectory: "C:\\plugin\\dispatch\\lib\\runtime",
    description: "Jig dispatch run <2026>",
  };

  test("runs the exact command line as the submitting user, in their session, with no time limit", () => {
    const written = scheduledTaskXml(task);
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    const text = written.value;
    expect(text).toContain('<?xml version="1.0" encoding="UTF-16"?>');
    expect(text).toContain("<UserId>S-1-5-21-1000-2000-3000-1001</UserId>");
    expect(text).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(text).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(text).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(text).toContain(
      "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    );
    expect(text).toContain(
      "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    );
    expect(text).toContain(
      "<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    );
    expect(text).not.toContain("<Triggers");
    expect(text).toContain(
      "<Command>C:\\Program Files\\bun\\bun.exe</Command>",
    );
    expect(text).toContain(
      "<WorkingDirectory>C:\\plugin\\dispatch\\lib\\runtime</WorkingDirectory>",
    );
    expect(text).toContain(
      "<Description>Jig dispatch run &lt;2026&gt;</Description>",
    );
    const args = /<Arguments>(.*)<\/Arguments>/.exec(text)?.[1] ?? "";
    expect(args).not.toMatch(/[<>'"]|&(?!(?:amp|lt|gt|quot|apos);)/);
    const unescaped = args
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
    expect(splitCommandLine(unescaped)).toEqual(task.argv.slice(1));
  });

  test("refuses a command line Task Scheduler would expand, or none at all", () => {
    for (const changed of [
      { ...task, argv: [...task.argv, "%PATH%"] },
      { ...task, workingDirectory: "C:\\100%\\dir" },
      { ...task, argv: [] },
      { ...task, argv: [""] },
    ]) {
      const written = scheduledTaskXml(changed);
      expect(written.ok).toBe(false);
      if (!written.ok) expect(written.failure.code).toBe("unsafe-command");
    }
  });
});

describe("writeScheduledTask", () => {
  test("writes the task's file as UTF-16 with a byte-order mark and registers it in Jig's folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "task-file-"));
    try {
      const written = writeScheduledTask("jig-run-abc", join(dir, "run"), {
        user: "S-1-5-21-1-2-3-1001",
        argv: ["C:\\bun.exe", "x"],
        workingDirectory: "C:\\plugin",
        description: "Jig dispatch run abc",
      });
      expect(written.ok).toBe(true);
      if (!written.ok) return;
      const file = join(dir, "run", "run.xml");
      const bytes = readFileSync(file);
      expect([...bytes.subarray(0, 2)]).toEqual([0xff, 0xfe]);
      expect(bytes.subarray(2).toString("utf16le")).toContain(
        "<Command>C:\\bun.exe</Command>",
      );
      expect(written.value.path).toBe("\\Jig\\jig-run-abc");
      expect(written.value.create.slice(1)).toEqual([
        "/Create",
        "/XML",
        file,
        "/TN",
        "\\Jig\\jig-run-abc",
        "/F",
      ]);
      expect(written.value.create[0]).toMatch(/\\System32\\schtasks\.exe$/);
      expect(written.value.start.slice(1)).toEqual([
        "/Run",
        "/TN",
        "\\Jig\\jig-run-abc",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("refuses a job name a task path or its lookup could not carry as it is", () => {
    const written = writeScheduledTask("jig-run-a'b", tmpdir(), {
      user: "S-1-5-21-1-2-3-1001",
      argv: ["C:\\bun.exe"],
      workingDirectory: "C:\\plugin",
      description: "x",
    });
    expect(written.ok).toBe(false);
  });
});

test("the task is looked up in Jig's folder by its name", () => {
  expect(scheduledTaskPath("jig-run-abc")).toBe("\\Jig\\jig-run-abc");
  const command = taskPresenceCommand("jig-run-abc").at(-1) ?? "";
  expect(command).toContain(
    "Get-ScheduledTask -TaskPath '\\Jig\\' -TaskName 'jig-run-abc'",
  );
  expect(command).toContain("'ObjectNotFound') { exit 3 }");
});

test("parseWhoamiSid reads the user's security identifier", () => {
  expect(parseWhoamiSid('"host\\me","S-1-5-21-1000-2000-3000-1001"\r\n')).toBe(
    "S-1-5-21-1000-2000-3000-1001",
  );
  expect(parseWhoamiSid("ERROR: Access is denied.\r\n")).toBeNull();
});
