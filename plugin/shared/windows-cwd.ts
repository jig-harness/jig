/**
 * Which of this user's processes have their working directory in a tree, on
 * native Windows, where there is no `/proc` and no `lsof`. One PowerShell
 * process compiles a small C# helper that walks every process once: it asks
 * each process for its owner (the user its access token names) and, for a
 * process of the probe's own user, reads the current directory from the
 * process's parameters block in its memory, as a debugger does. Windows
 * offers no other way to read another process's working directory.
 *
 * The judgment, process by process:
 *
 * - A process that ended while it was read is nothing.
 * - A process whose token the probe is denied, or whose owner is another
 *   user, is not this user's and is skipped: Windows grants a user's own
 *   processes to that user, and withholds other users', the system's and
 *   the services' from a probe without elevation. This is the Windows form
 *   of the Linux rule that skips another user's processes and those holding
 *   privileges their owner lacks.
 * - A process of this user whose directory cannot be read (an elevated one
 *   whose token the probe may read but whose memory it may not is the usual
 *   case) makes the scan blocked: it could be in any tree.
 * - A process whose ownership cannot be told for another reason (an error
 *   other than "denied" or "ended") blocks the scan too.
 * - A helper that fails to compile or run, runs past its deadline, or prints
 *   a listing without its header or its closing count is no answer.
 *
 * What it does not see: a process of this user that Windows will not let the
 * probe open at all, an elevated process whose token is closed to a probe
 * without elevation among them, reads as another user's and is skipped; so do
 * processes in another user's session. A directory is compared by its final
 * name, the one Windows gives after resolving junctions, substituted drives
 * and short names; when that name cannot be read (the directory was removed
 * under the process) the name the process holds is compared as it is.
 *
 * Paths compare as Windows compares them: without regard to case, with `\`
 * and `/` both separators, a trailing separator ignored and the `\\?\` prefix
 * stripped; a subdirectory is inside its tree, a sibling sharing a prefix
 * (`C:\w\tree2` beside `C:\w\tree`) is not.
 */
import { realpathSync } from "node:fs";
import { win32 } from "node:path";
import { swallow } from "./errors.ts";
import type { RunResult } from "./orca-workspace/runner.ts";

/**
 * The helper. It prints, as UTF-8 written straight to standard output (no
 * console code page in between), a header naming the probe's own user, one
 * `<pid>\t<state>[\t<detail>]` line per process and a closing
 * `end\t<count>` line. `<state>` is `dir` (with the directory), `gone`,
 * `other`, `unreadable` or `error` (with why).
 */
const HELPER = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class JigCwd {
  const uint QueryLimited = 0x1000, VmRead = 0x0010, TokenQuery = 0x0008;
  const int AccessDenied = 5, InvalidParameter = 87, StillActive = 259;

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr process, out int code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsWow64Process(IntPtr process, out bool wow64);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern int GetFinalPathNameByHandleW(IntPtr file, StringBuilder path, int size, int flags);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returned);
  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationProcess(IntPtr process, int infoClass, byte[] info, int length, out int returned);

  static bool Alive(IntPtr process) {
    int code;
    return !GetExitCodeProcess(process, out code) || code == StillActive;
  }

  // The owner's security identifier, or null with the Win32 error that
  // stopped the read.
  static string Owner(IntPtr process, out int error) {
    IntPtr token;
    error = 0;
    if (!OpenProcessToken(process, TokenQuery, out token)) {
      error = Marshal.GetLastWin32Error();
      return null;
    }
    IntPtr buffer = IntPtr.Zero;
    try {
      int needed;
      GetTokenInformation(token, 1, IntPtr.Zero, 0, out needed);
      if (needed <= 0) {
        error = Marshal.GetLastWin32Error();
        return null;
      }
      buffer = Marshal.AllocHGlobal(needed);
      if (!GetTokenInformation(token, 1, buffer, needed, out needed)) {
        error = Marshal.GetLastWin32Error();
        return null;
      }
      return new SecurityIdentifier(Marshal.ReadIntPtr(buffer)).Value;
    } finally {
      if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
      CloseHandle(token);
    }
  }

  static byte[] Read(IntPtr process, long address, int size) {
    byte[] buffer = new byte[size];
    IntPtr read;
    if (address == 0 || !ReadProcessMemory(process, new IntPtr(address), buffer, new IntPtr(size), out read)) return null;
    return read.ToInt64() == size ? buffer : null;
  }

  static string Text(IntPtr process, int length, long address) {
    if (length == 0 || length % 2 != 0) return null;
    byte[] chars = Read(process, address, length);
    return chars == null ? null : Encoding.Unicode.GetString(chars);
  }

  // The current directory in the process parameters block: the 64-bit
  // layout, or the 32-bit one a WOW64 process keeps up to date.
  static string Directory(IntPtr process) {
    bool wow64;
    int returned;
    if (!IsWow64Process(process, out wow64)) return null;
    if (wow64) {
      byte[] peb = new byte[8];
      if (NtQueryInformationProcess(process, 26, peb, 8, out returned) != 0) return null;
      byte[] parameters = Read(process, BitConverter.ToInt64(peb, 0) + 0x10, 4);
      if (parameters == null) return null;
      byte[] name = Read(process, (long)BitConverter.ToUInt32(parameters, 0) + 0x24, 8);
      if (name == null) return null;
      return Text(process, BitConverter.ToUInt16(name, 0), BitConverter.ToUInt32(name, 4));
    }
    byte[] basic = new byte[48];
    if (NtQueryInformationProcess(process, 0, basic, 48, out returned) != 0) return null;
    byte[] block = Read(process, BitConverter.ToInt64(basic, 8) + 0x20, 8);
    if (block == null) return null;
    byte[] text = Read(process, BitConverter.ToInt64(block, 0) + 0x38, 16);
    if (text == null) return null;
    return Text(process, BitConverter.ToUInt16(text, 0), BitConverter.ToInt64(text, 8));
  }

  // The directory's final name: junctions, substituted drives and short
  // names resolved. The name as held when the directory cannot be opened.
  static string Final(string directory) {
    IntPtr file = CreateFileW(directory, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
    if (file == new IntPtr(-1)) return directory;
    try {
      StringBuilder path = new StringBuilder(32768);
      int length = GetFinalPathNameByHandleW(file, path, path.Capacity, 0);
      return length > 0 && length < path.Capacity ? path.ToString() : directory;
    } finally {
      CloseHandle(file);
    }
  }

  static string Probe(int pid, string self) {
    IntPtr process = OpenProcess(QueryLimited, false, pid);
    if (process == IntPtr.Zero) {
      int error = Marshal.GetLastWin32Error();
      if (error == InvalidParameter) return "gone";
      return error == AccessDenied ? "other" : "error\topen " + error;
    }
    string owner;
    try {
      if (!Alive(process)) return "gone";
      int error;
      owner = Owner(process, out error);
      if (owner == null) {
        if (error == AccessDenied) return "other";
        return Alive(process) ? "error\towner " + error : "gone";
      }
    } finally {
      CloseHandle(process);
    }
    if (owner != self) return "other";
    process = OpenProcess(QueryLimited | VmRead, false, pid);
    if (process == IntPtr.Zero) {
      int error = Marshal.GetLastWin32Error();
      return error == InvalidParameter ? "gone" : "unreadable\topen " + error;
    }
    try {
      string directory = Directory(process);
      if (directory != null) return "dir\t" + Final(directory);
      return Alive(process) ? "unreadable\tmemory" : "gone";
    } finally {
      CloseHandle(process);
    }
  }

  public static int Run() {
    if (IntPtr.Size != 8) {
      Console.Error.WriteLine("the working-directory probe needs a 64-bit PowerShell");
      return 3;
    }
    string self = WindowsIdentity.GetCurrent().User.Value;
    StringBuilder output = new StringBuilder();
    output.Append("jig-cwd\t").Append(self).Append('\n');
    int count = 0;
    foreach (Process each in Process.GetProcesses()) {
      int pid = each.Id;
      each.Dispose();
      // The idle process is the kernel's, not a process anyone works in.
      if (pid == 0) continue;
      output.Append(pid).Append('\t').Append(Probe(pid, self)).Append('\n');
      count++;
    }
    output.Append("end\t").Append(count).Append('\n');
    byte[] bytes = new UTF8Encoding(false).GetBytes(output.ToString());
    using (Stream stdout = Console.OpenStandardOutput()) stdout.Write(bytes, 0, bytes.Length);
    return 0;
  }
}
`;

/** The PowerShell script that compiles the helper and runs it once. */
export const WINDOWS_CWD_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
${HELPER.trim()}
'@
exit [JigCwd]::Run()
`;

/** Windows' own directory, where the probe runs so it never sits in a tree. */
export function windowsSystemRoot(
  env: Record<string, string | undefined> = process.env,
): string {
  return env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
}

/** Windows PowerShell by its absolute path, so no directory earlier on `PATH` supplies another. */
export function windowsPowerShell(
  env: Record<string, string | undefined> = process.env,
): string {
  return win32.join(
    windowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

/**
 * The probe's command line. The script travels encoded on the command line
 * (`-EncodedCommand`, UTF-16LE in base64), since the probe runners pass an
 * argument list and no standard input; it stays well inside Windows' 32,767
 * character limit on a command line.
 */
export function windowsCwdArgv(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [
    windowsPowerShell(env),
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-EncodedCommand",
    Buffer.from(WINDOWS_CWD_SCRIPT, "utf16le").toString("base64"),
  ];
}

/** One process the Windows listing found working in a directory. */
export interface WindowsCwdEntry {
  pid: string;
  path: string;
}

/** The Windows listing read: the processes with a directory and the first reason one may be missed, or why it is no answer. */
export type WindowsCwdListing =
  | { entries: WindowsCwdEntry[]; blocked: string | null }
  | { unknown: string };

/** At most this many characters of a failed helper's diagnostic go into a reason. */
const DIAGNOSTIC_CHARS = 300;

function failed(listed: RunResult): string {
  const said = (listed.stderr.trim() || listed.stdout.trim() || "no output")
    .replace(/\s+/g, " ")
    .slice(0, DIAGNOSTIC_CHARS);
  return `the Windows process listing failed (exit ${listed.status}): ${said}`;
}

const ROW = /^(\d+)\t(dir|gone|other|unreadable|error)(?:\t(.*))?$/;

/** Why one row keeps the scan from answering for any tree, or `null`. */
function rowBlocks(pid: string, state: string, detail: string): string | null {
  if (state === "unreadable")
    return `process ${pid}'s working directory cannot be read (${detail})`;
  if (state === "error")
    return `whether process ${pid} is this user's cannot be told (${detail})`;
  return null;
}

/** The helper's output read by the judgment the module states. */
export function readWindowsCwdListing(listed: RunResult): WindowsCwdListing {
  if (listed.status !== 0) return { unknown: failed(listed) };
  const lines = listed.stdout.split(/\r?\n/);
  while (lines.at(-1) === "") lines.pop();
  if (!/^jig-cwd\tS-1-[\d-]+$/.test(lines[0] ?? ""))
    return {
      unknown: `the Windows process listing has no header: ${failed(listed)}`,
    };
  const end = /^end\t(\d+)$/.exec(lines.at(-1) ?? "");
  const rows = lines.slice(1, -1);
  if (end === null || lines.length < 2 || Number(end[1]) !== rows.length)
    return { unknown: "the Windows process listing was cut short" };
  const entries: WindowsCwdEntry[] = [];
  let blocked: string | null = null;
  for (const line of rows) {
    const row = ROW.exec(line);
    if (row === null)
      return {
        unknown: `the Windows process listing has a line it cannot read: ${line.slice(0, DIAGNOSTIC_CHARS)}`,
      };
    const [, pid, state, detail = ""] = row as unknown as [
      string,
      string,
      string,
      string | undefined,
    ];
    if (state === "dir") {
      if (detail === "")
        return {
          unknown: `the Windows process listing gave process ${pid} an empty directory`,
        };
      entries.push({ pid, path: detail });
      continue;
    }
    blocked ??= rowBlocks(pid, state, detail);
  }
  return { entries, blocked };
}

/** A Windows path as Windows compares it: one separator, no `\\?\` prefix, no trailing separator, one case. */
export function windowsPathKey(path: string): string {
  let p = path.replace(/\//g, "\\");
  if (/^\\\\\?\\UNC\\/i.test(p)) p = `\\\\${p.slice(8)}`;
  else if (p.startsWith("\\\\?\\")) p = p.slice(4);
  const unc = p.startsWith("\\\\");
  p = p.replace(/\\+/g, "\\").replace(/\\$/, "");
  return (unc ? `\\${p}` : p).toUpperCase();
}

/** Whether the Windows directory `cwd` is `top` or under it. */
export function insideWindows(cwd: string, top: string): boolean {
  const c = windowsPathKey(cwd);
  const t = windowsPathKey(top);
  return c === t || c.startsWith(`${t}\\`);
}

/**
 * The tree's final name, as the helper reports a process's directory: the
 * name given when it cannot be resolved (the tree is gone, or the caller
 * holds no right to it), so a comparison still runs.
 */
export function windowsTreeName(top: string): string {
  try {
    return realpathSync.native(top);
  } catch (error) {
    swallow(error, "an unresolvable tree is compared by the name given");
    return top;
  }
}
