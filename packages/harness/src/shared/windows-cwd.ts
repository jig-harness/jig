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
 *   privileges their owner lacks. A denied process is still asked after in
 *   the session list, which names an owner without opening the process: one
 *   it names as this user's makes the scan blocked.
 * - A protected process of this user that denies the memory read (an
 *   antimalware helper, say) is skipped: only a signed system component runs
 *   protected, and its owner lacks the privilege to read it, which is the
 *   Linux rule for a process holding privileges its owner lacks.
 * - Windows' own text input process (`ctfmon.exe` in the system directory)
 *   that another user's running process started, as a system service does,
 *   and that denies the memory read is skipped: Windows runs one in every
 *   logged-on session above its user's integrity, so it would otherwise block
 *   every scan. One this user's process started, or whose starter has ended
 *   or cannot be told, may have been started in a tree and blocks. A younger
 *   process that only reuses the starter's id is not the starter: creation
 *   times come from the system's process list, which gives them without
 *   opening a process. Only that program: any other process above the probe's
 *   integrity may be one a person works in.
 * - Any other process of this user whose directory cannot be read (an
 *   elevated one whose token the probe may read but whose memory it may not
 *   is the usual case) or cannot be resolved to its final name makes the
 *   scan blocked: it could be in any tree.
 * - A process whose ownership cannot be told for another reason (an error
 *   other than "denied" or "ended") blocks the scan too.
 * - A helper that fails to compile or run, runs past its deadline, or prints
 *   a listing without its header or its closing count is no answer.
 *
 * What it does not see: a process of this user that Windows will not let the
 * probe open and whose owner the session list does not name reads as another
 * user's and is skipped. A directory is compared by its final name, the one
 * Windows gives after resolving junctions, substituted drives and short
 * names. The name is asked of a duplicate of the handle the process itself
 * holds on its current directory, so the probe never opens a path by name: a
 * string in another process's memory, or a link swapped under it, cannot send
 * the probe's credentials to a share. A final name that is not on a drive
 * letter (a share, a volume with none) leaves the scan blocked, as does a
 * handle that cannot be duplicated or changes while it is read.
 *
 * It runs only on x64 Windows: it reads the process parameters block at the
 * x64 and WOW64 offsets, and refuses to answer on another architecture.
 *
 * Paths compare as Windows compares them: without regard to case, with `\`
 * and `/` both separators, a trailing separator ignored and the `\\?\` prefix
 * stripped; a subdirectory is inside its tree, a sibling sharing a prefix
 * (`C:\w\tree2` beside `C:\w\tree`) is not.
 */
import { realpathSync } from "node:fs";
import { win32 } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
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
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

public static class JigCwd {
  const uint QueryLimited = 0x1000, VmRead = 0x0010, DupHandle = 0x0040, TokenQuery = 0x0008;
  const int AccessDenied = 5, InvalidParameter = 87, StillActive = 259;
  const int LengthMismatch = unchecked((int)0xC0000004);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr process, out int code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsWow64Process(IntPtr process, out bool wow64);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsWow64Process2(IntPtr process, out ushort processMachine, out ushort nativeMachine);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr copy, uint access, bool inherit, uint options);
  [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool WTSEnumerateProcessesExW(IntPtr server, ref int level, int session, out IntPtr info, out int count);
  [DllImport("wtsapi32.dll")]
  static extern bool WTSFreeMemoryExW(int typeClass, IntPtr memory, int count);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern int GetFinalPathNameByHandleW(IntPtr file, StringBuilder path, int size, int flags);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returned);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder path, ref int size);
  [DllImport("ntdll.dll")]
  static extern int NtQueryInformationProcess(IntPtr process, int infoClass, byte[] info, int length, out int returned);
  [DllImport("ntdll.dll")]
  static extern int NtQuerySystemInformation(int infoClass, IntPtr info, int length, out int returned);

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

  [StructLayout(LayoutKind.Sequential)]
  struct ProcessInfo {
    public int SessionId, ProcessId;
    public IntPtr Name, UserSid;
    public int Threads, Handles, Pagefile, PeakPagefile, WorkingSet, PeakWorkingSet;
    public long UserTime, KernelTime;
  }

  // The owners the session list names, which it does without opening any
  // process; null when the list cannot be read.
  static Dictionary<int, string> Listed() {
    int level = 1, count;
    IntPtr info;
    if (!WTSEnumerateProcessesExW(IntPtr.Zero, ref level, -2, out info, out count)) return null;
    try {
      Dictionary<int, string> owners = new Dictionary<int, string>();
      int size = Marshal.SizeOf(typeof(ProcessInfo));
      for (int i = 0; i < count; i++) {
        ProcessInfo each = (ProcessInfo)Marshal.PtrToStructure(new IntPtr(info.ToInt64() + (long)i * size), typeof(ProcessInfo));
        if (each.UserSid != IntPtr.Zero) owners[each.ProcessId] = new SecurityIdentifier(each.UserSid).Value;
      }
      return owners;
    } finally {
      WTSFreeMemoryExW(1, info, count);
    }
  }

  // When each listed process was created, from the system's process list at
  // the x64 offsets, which opens no process; null when it cannot be read.
  static Dictionary<int, long> Born() {
    for (int size = 1 << 20; size <= 1 << 26; size *= 2) {
      IntPtr info = Marshal.AllocHGlobal(size);
      try {
        int returned;
        int status = NtQuerySystemInformation(5, info, size, out returned);
        if (status == LengthMismatch) continue;
        if (status != 0) return null;
        Dictionary<int, long> born = new Dictionary<int, long>();
        long at = info.ToInt64();
        while (true) {
          IntPtr entry = new IntPtr(at);
          born[(int)Marshal.ReadInt64(entry, 0x50)] = Marshal.ReadInt64(entry, 0x20);
          int next = Marshal.ReadInt32(entry);
          if (next == 0) return born;
          at += next;
        }
      } finally {
        Marshal.FreeHGlobal(info);
      }
    }
    return null;
  }

  // What a process Windows denies the probe is: this user's, which blocks,
  // or another's.
  static string Denied(int pid, string self, Dictionary<int, string> owners) {
    string owner;
    if (owners == null) return "error\towners unlisted";
    return owners.TryGetValue(pid, out owner) && owner == self ? "unreadable\tdenied" : "other";
  }

  static byte[] Read(IntPtr process, long address, int size) {
    byte[] buffer = new byte[size];
    IntPtr read;
    if (address == 0 || !ReadProcessMemory(process, new IntPtr(address), buffer, new IntPtr(size), out read)) return null;
    return read.ToInt64() == size ? buffer : null;
  }

  // The handle the process holds on its current directory, from its process
  // parameters block: the 64-bit layout, or the 32-bit one a WOW64 process
  // keeps up to date. Zero when it cannot be read.
  static long CurrentDirectory(IntPtr process) {
    bool wow64;
    int returned;
    if (!IsWow64Process(process, out wow64)) return 0;
    if (wow64) {
      byte[] peb = new byte[8];
      if (NtQueryInformationProcess(process, 26, peb, 8, out returned) != 0) return 0;
      byte[] parameters = Read(process, BitConverter.ToInt64(peb, 0) + 0x10, 4);
      if (parameters == null) return 0;
      byte[] held = Read(process, (long)BitConverter.ToUInt32(parameters, 0) + 0x2C, 4);
      return held == null ? 0 : BitConverter.ToInt32(held, 0);
    }
    byte[] basic = new byte[48];
    if (NtQueryInformationProcess(process, 0, basic, 48, out returned) != 0) return 0;
    byte[] block = Read(process, BitConverter.ToInt64(basic, 8) + 0x20, 8);
    if (block == null) return 0;
    byte[] handle = Read(process, BitConverter.ToInt64(block, 0) + 0x48, 8);
    return handle == null ? 0 : BitConverter.ToInt64(handle, 0);
  }

  // The final name of the directory behind the process's handle: junctions,
  // substituted drives and short names resolved, with no path opened. Null
  // for anything but a drive letter's directory, when the process changed
  // directory during the read, and when it cannot be resolved.
  static string Final(IntPtr process, long held) {
    IntPtr copy;
    if (!DuplicateHandle(process, new IntPtr(held), GetCurrentProcess(), out copy, 0, false, 2)) return null;
    try {
      // The value still names the directory only if the process still holds it.
      if (CurrentDirectory(process) != held) return null;
      StringBuilder path = new StringBuilder(32768);
      int length = GetFinalPathNameByHandleW(copy, path, path.Capacity, 0);
      if (length <= 0 || length >= path.Capacity) return null;
      string name = path.ToString();
      bool drive = name.Length > 6 && name.StartsWith(@"\\?\", StringComparison.Ordinal) && name[5] == ':';
      return drive ? name : null;
    } finally {
      CloseHandle(copy);
    }
  }

  // Whether Windows runs the process protected, which keeps its memory from
  // its own user.
  static bool Protected(IntPtr process) {
    byte[] level = new byte[1];
    int returned;
    return NtQueryInformationProcess(process, 61, level, 1, out returned) == 0 && level[0] != 0;
  }

  // Whether the process runs Windows' own text input program, by the full
  // path of its image.
  static bool TextInput(IntPtr process) {
    StringBuilder path = new StringBuilder(32768);
    int size = path.Capacity;
    return QueryFullProcessImageNameW(process, 0, path, ref size) &&
      string.Equals(path.ToString(), Path.Combine(Environment.SystemDirectory, "ctfmon.exe"), StringComparison.OrdinalIgnoreCase);
  }

  // Whether another user's process, still running and older than this one,
  // started it, as a system service does. Anything unread answers no.
  static bool StartedByAnother(IntPtr process, string self, Dictionary<int, string> owners, Dictionary<int, long> born) {
    byte[] basic = new byte[48];
    int returned, error;
    if (NtQueryInformationProcess(process, 0, basic, 48, out returned) != 0) return false;
    int pid = (int)BitConverter.ToInt64(basic, 40);
    if (pid == 0) return false;
    long child, since, parent, exited, kernel, user;
    // A process listed under the starter's id after the owners were, and no
    // younger than this one, has held that id all along: it is the starter.
    if (!GetProcessTimes(process, out child, out exited, out kernel, out user)) return false;
    if (born == null || !born.TryGetValue(pid, out since) || since > child) return false;
    IntPtr starter = OpenProcess(QueryLimited, false, pid);
    if (starter == IntPtr.Zero) return Marshal.GetLastWin32Error() == AccessDenied && Denied(pid, self, owners) == "other";
    try {
      if (!Alive(starter)) return false;
      // The id may have been taken again since the list was read.
      if (!GetProcessTimes(starter, out parent, out exited, out kernel, out user) || parent > child) return false;
      string owner = Owner(starter, out error);
      if (owner == null) return error == AccessDenied && Denied(pid, self, owners) == "other";
      return owner != self;
    } finally {
      CloseHandle(starter);
    }
  }

  static string Probe(int pid, string self, Dictionary<int, string> owners, Dictionary<int, long> born) {
    IntPtr process = OpenProcess(QueryLimited, false, pid);
    if (process == IntPtr.Zero) {
      int error = Marshal.GetLastWin32Error();
      if (error == InvalidParameter) return "gone";
      return error == AccessDenied ? Denied(pid, self, owners) : "error\topen " + error;
    }
    string owner;
    bool shielded;
    try {
      if (!Alive(process)) return "gone";
      shielded = Protected(process) || (TextInput(process) && StartedByAnother(process, self, owners, born));
      int error;
      owner = Owner(process, out error);
      if (owner == null) {
        if (error == AccessDenied) return Denied(pid, self, owners);
        return Alive(process) ? "error\towner " + error : "gone";
      }
    } finally {
      CloseHandle(process);
    }
    if (owner != self) return "other";
    process = OpenProcess(QueryLimited | VmRead | DupHandle, false, pid);
    if (process == IntPtr.Zero) {
      int error = Marshal.GetLastWin32Error();
      if (error == InvalidParameter) return "gone";
      return error == AccessDenied && shielded ? "other" : "unreadable\topen " + error;
    }
    try {
      long held = CurrentDirectory(process);
      if (held != 0) {
        string name = Final(process, held);
        if (name != null) return "dir\t" + name;
        return Alive(process) ? "unreadable\tfinal name" : "gone";
      }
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
    ushort emulated, native;
    if (!IsWow64Process2(GetCurrentProcess(), out emulated, out native) || native != 0x8664) {
      Console.Error.WriteLine("the working-directory probe runs on x64 Windows only");
      return 3;
    }
    // The processes first, their owners after: one in the first list and not
    // in the second has ended, never one started in between.
    Process[] processes = Process.GetProcesses();
    Dictionary<int, string> owners = Listed();
    Dictionary<int, long> born = Born();
    string self = WindowsIdentity.GetCurrent().User.Value;
    StringBuilder output = new StringBuilder();
    output.Append("jig-cwd\t").Append(self).Append('\n');
    int count = 0;
    foreach (Process each in processes) {
      int pid = each.Id;
      each.Dispose();
      // The idle process is the kernel's, not a process anyone works in.
      if (pid == 0) continue;
      output.Append(pid).Append('\t').Append(Probe(pid, self, owners, born)).Append('\n');
      count++;
    }
    output.Append("end\t").Append(count).Append('\n');
    byte[] bytes = new UTF8Encoding(false).GetBytes(output.ToString());
    using (Stream stdout = Console.OpenStandardOutput()) stdout.Write(bytes, 0, bytes.Length);
    return 0;
  }
}
`;

/**
 * The helper without its comment lines and indentation, which would push the
 * encoded command line past Windows' limit.
 */
const COMPACT_HELPER = HELPER.replace(/^[ \t]*(?:\/\/.*)?\n/gm, "").replace(
  /^ +/gm,
  "",
);

/** The PowerShell script that compiles the helper and runs it once. */
export const WINDOWS_CWD_SCRIPT = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
${COMPACT_HELPER.trim()}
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
function windowsPowerShell(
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

/** A directory as the helper prints one: on a drive, `\\?\` or not. */
const ABSOLUTE = /^(?:\\\\\?\\)?[A-Za-z]:\\/;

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
  return readRows(rows);
}

/** One row read, or why the whole listing is no answer. */
function readRow(
  line: string,
): { pid: string; state: string; detail: string } | { unknown: string } {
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
  if (state === "dir" && !ABSOLUTE.test(detail))
    return {
      unknown: `the Windows process listing gave process ${pid} no absolute directory`,
    };
  return { pid, state, detail };
}

/** A whole listing's rows, each process named once. */
function readRows(rows: string[]): WindowsCwdListing {
  const entries: WindowsCwdEntry[] = [];
  const seen = new Set<string>();
  let blocked: string | null = null;
  for (const line of rows) {
    const row = readRow(line);
    if ("unknown" in row) return row;
    const { pid, state, detail } = row;
    if (seen.has(pid))
      return {
        unknown: `the Windows process listing names process ${pid} twice`,
      };
    seen.add(pid);
    if (state === "dir") entries.push({ pid, path: detail });
    else blocked ??= rowBlocks(pid, state, detail);
  }
  // The listing's own PowerShell is always a process with a directory.
  if (entries.length === 0)
    return { unknown: "the Windows process listing has no directory at all" };
  return { entries, blocked };
}

/** A Windows path as Windows compares it: one separator, no `\\?\` prefix, no trailing separator, one case. */
export function windowsPathKey(path: string): string {
  let p = path.replace(/\//g, "\\");
  if (/^\\\\\?\\UNC\\/i.test(p)) p = `\\\\${p.slice(8)}`;
  else if (p.startsWith("\\\\?\\")) p = p.slice(4);
  const unc = p.startsWith("\\\\");
  p = p.replace(/\\+/g, "\\").replace(/\\$/, "");
  // One code unit for one, as Windows folds case: `ß` never becomes `SS`.
  return (unc ? `\\${p}` : p).replace(/./g, (c) => {
    const upper = c.toUpperCase();
    return upper.length === c.length ? upper : c;
  });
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
