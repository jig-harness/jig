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
 * - A process of this user whose directory cannot be read (an elevated one
 *   whose token the probe may read but whose memory it may not is the usual
 *   case) or cannot be resolved to its final name makes the scan blocked: it
 *   could be in any tree.
 * - A process whose ownership cannot be told for another reason (an error
 *   other than "denied" or "ended") blocks the scan too.
 * - A helper that fails to compile or run, runs past its deadline, or prints
 *   a listing without its header or its closing count is no answer.
 *
 * What it does not see: a process of this user that Windows will not let the
 * probe open and whose owner the session list does not name reads as another
 * user's and is skipped. A directory is compared by its final name, the one
 * Windows gives after resolving junctions, substituted drives and short
 * names. Only a directory on a local drive is opened to read it: the string
 * comes from another process's memory, and opening a share would send the
 * probe's credentials to it. A directory on a share, on a drive this logon
 * session does not map, or that fails to open leaves the scan blocked.
 * Before opening it, each component is checked without following it: a
 * junction is followed only to a local drive or volume, and a symbolic link,
 * or another reparse point that names a different path, leaves the scan
 * blocked, since it could lead to a share.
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
using System.Collections.Generic;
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
  static extern bool IsWow64Process2(IntPtr process, out ushort processMachine, out ushort nativeMachine);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern uint GetDriveTypeW(string root);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern uint GetFileAttributesW(string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool DeviceIoControl(IntPtr file, uint code, IntPtr input, int inputSize, byte[] output, int outputSize, out int returned, IntPtr overlapped);
  [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool WTSEnumerateProcessesExW(IntPtr server, ref int level, int session, out IntPtr info, out int count);
  [DllImport("wtsapi32.dll")]
  static extern bool WTSFreeMemoryExW(int typeClass, IntPtr memory, int count);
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

  // A reparse point's own data, read without following it; null when it
  // cannot be read.
  static byte[] Reparse(string path) {
    IntPtr file = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    if (file == new IntPtr(-1)) return null;
    try {
      byte[] data = new byte[16384];
      int returned;
      return DeviceIoControl(file, 0x000900A8, IntPtr.Zero, 0, data, data.Length, out returned, IntPtr.Zero) ? data : null;
    } finally {
      CloseHandle(file);
    }
  }

  // Whether opening the directory stays on this machine. Components are
  // checked from the root down, so none is reached through an unchecked one.
  static bool StaysLocal(string directory, int links) {
    if (directory.Length < 3 || !char.IsLetter(directory[0]) || directory[1] != ':' || directory[2] != '\\') return false;
    // Removable, fixed and RAM disks; never a network drive or an unmapped one.
    uint type = GetDriveTypeW(directory.Substring(0, 3));
    if (type != 2 && type != 3 && type != 6) return false;
    string[] parts = directory.Substring(3).Split(new char[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
    string path = directory.Substring(0, 2);
    for (int i = 0; i < parts.Length; i++) {
      path = path + "\\" + parts[i];
      uint attributes = GetFileAttributesW(path);
      if (attributes == 0xFFFFFFFF) return false;
      if ((attributes & 0x400) == 0) continue;
      byte[] data = Reparse(path);
      if (data == null) return false;
      uint tag = BitConverter.ToUInt32(data, 0);
      // Not a name for another path (a cloud file's placeholder, say).
      if ((tag & 0x20000000) == 0) continue;
      // Only a junction's target is followed; a symbolic link is refused.
      if (tag != 0xA0000003) return false;
      string target = Encoding.Unicode.GetString(data, 16 + BitConverter.ToUInt16(data, 8), BitConverter.ToUInt16(data, 10));
      if (!target.StartsWith("\\??\\", StringComparison.Ordinal)) return false;
      target = target.Substring(4);
      // A volume mounted in a folder.
      if (target.StartsWith("Volume{", StringComparison.OrdinalIgnoreCase)) continue;
      if (links == 0) return false;
      string rest = string.Join("\\", parts, i + 1, parts.Length - i - 1);
      return StaysLocal(target.TrimEnd('\\') + "\\" + rest, links - 1);
    }
    return true;
  }

  // The directory's final name: junctions, substituted drives and short
  // names resolved. Null for anything but a local drive's directory, which
  // alone is opened, and when it cannot be resolved.
  static string Final(string directory) {
    if (!StaysLocal(directory, 16)) return null;
    IntPtr file = CreateFileW(directory, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
    if (file == new IntPtr(-1)) return null;
    try {
      StringBuilder path = new StringBuilder(32768);
      int length = GetFinalPathNameByHandleW(file, path, path.Capacity, 0);
      return length > 0 && length < path.Capacity ? path.ToString() : null;
    } finally {
      CloseHandle(file);
    }
  }

  static string Probe(int pid, string self, Dictionary<int, string> owners) {
    IntPtr process = OpenProcess(QueryLimited, false, pid);
    if (process == IntPtr.Zero) {
      int error = Marshal.GetLastWin32Error();
      if (error == InvalidParameter) return "gone";
      return error == AccessDenied ? Denied(pid, self, owners) : "error\topen " + error;
    }
    string owner;
    try {
      if (!Alive(process)) return "gone";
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
    process = OpenProcess(QueryLimited | VmRead, false, pid);
    if (process == IntPtr.Zero) {
      int error = Marshal.GetLastWin32Error();
      return error == InvalidParameter ? "gone" : "unreadable\topen " + error;
    }
    try {
      string directory = Directory(process);
      if (directory != null) {
        string name = Final(directory);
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
    string self = WindowsIdentity.GetCurrent().User.Value;
    StringBuilder output = new StringBuilder();
    output.Append("jig-cwd\t").Append(self).Append('\n');
    int count = 0;
    foreach (Process each in processes) {
      int pid = each.Id;
      each.Dispose();
      // The idle process is the kernel's, not a process anyone works in.
      if (pid == 0) continue;
      output.Append(pid).Append('\t').Append(Probe(pid, self, owners)).Append('\n');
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
const COMPACT_HELPER = HELPER.replace(/^\s*(?:\/\/.*)?\n/gm, "").replace(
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
