/**
 * Which of this user's processes have their working directory in a tree, as
 * the machine a runner reaches can tell it: from `/proc` where the host has
 * it, else from `lsof`. An answer is complete or it is no answer: the
 * listing is accepted only when every error it reported names a process
 * that ended while it was read, or one whose working directory the kernel
 * hides from its owner because the process holds privileges its owner lacks
 * (a service manager, say), which no session started in a worktree does, or
 * because it runs in a nested PID namespace (a container whose runtime
 * started it as root and dropped to the owner's uid) and none of its mounts
 * shows the tree. `lsof`'s warning about a mount it
 * cannot stat is judged for each tree (`lsof-mounts.ts`): it is set aside
 * unless the mount holds the tree or lies inside it, the tree named both as
 * given and as resolved on the probed host; a tree that cannot be resolved
 * there is no answer while such a warning stands. A process whose working
 * directory cannot be read because its path is too long for the kernel to
 * return is no answer either: its directory may lie inside any tree, so the
 * collector refuses rather than pass it over, and a worktree a process still
 * uses is never removed. Any other error, a
 * process of the probe's own PID namespace whose directory cannot be read
 * for another reason included, means a process in the tree could have been
 * missed; one that is exiting and has released its directory in every thread
 * works in no tree and is passed over.
 *
 * The nested-namespace boundary: `NStgid:` lists a process's pid in each
 * PID namespace from the probe's own down to the process's, so more than
 * one pid means a namespace nested under the probe's, provided `/proc`
 * is the probe's own namespace's (checked before any such process is
 * accepted: the probe's own `NStgid:` holds one pid). Such a process is set
 * aside, and its mounts are compared with each tree asked about
 * (`nested-mounts.ts`): one that mounts the tree, a directory holding it or
 * one inside it, at whatever path, may work there, so that tree has no
 * answer, while every other tree keeps its complete one. A process set
 * aside whose mounts cannot be read leaves every tree without an answer,
 * and so does one whose status does not say which namespace it runs in. A
 * tree whose real name cannot be told, one that is gone included, has no
 * answer while a process set aside shows any mounts.
 *
 * This user's processes are those whose `/proc/<pid>` belongs to the probe's
 * effective user, which the kernel keeps as the process's own effective user.
 * The links inside it belong to root instead when the process is not dumpable
 * (it runs a program its owner cannot read, say, or asked for it), so such a
 * process is listed as hidden: a container's is set aside like any other,
 * and an ordinary one of the probe's own PID namespace (an SSH agent, say) is
 * passed over.
 *
 * A sandbox an agent starts itself (an unprivileged user namespace, as
 * bubblewrap makes) stays readable by its owner and is listed like any
 * other process. A container sharing the probe's PID namespace
 * (`--pid=host`) shows one pid and is no answer for any tree.
 *
 * What the comparison does not see, and reports as no holder: a container
 * that reaches the tree through another file system (an overlay laid over
 * it, a network share of its own), and a process confined by `chroot` to a
 * directory that is no mount point (a browser's sandbox), whose list of
 * mounts is empty.
 *
 * On native Windows the listing comes from `windows-cwd.ts` instead, which
 * states its own judgment; the scan, `holdersIn` and `cwdHolders` answer
 * through the same types there.
 */
import type { RunResult } from "./orca-workspace/runner.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";
import { inside, readMountWarnings, relatedMount } from "./lsof-mounts.ts";
import {
  exitedPids,
  mountsArgv,
  nestedAnswer,
  readNestedMounts,
  showsMounts,
  type NestedMounts,
  type SetAside,
} from "./nested-mounts.ts";
import {
  insideWindows,
  readWindowsCwdListing,
  windowsCwdArgv,
  windowsSystemRoot,
  windowsTreeName,
  type WindowsCwdListing,
} from "./windows-cwd.ts";

/** Runs one probe command on the host the tree is on; `cwd` is where it runs. */
export type ProbeRun = (argv: string[], cwd?: string) => RunResult;

/**
 * Lists this user's processes and their working directories:
 * `/proc/<pid>\t<cwd>` lines from `/proc` where the host has it (an empty
 * `<cwd>` when it cannot be read, `hidden /proc/<pid>` when the link is not
 * the process's own user's), else `lsof`'s `p<pid>`/`n<cwd>` fields. The
 * error parser reads untranslated `find` diagnostics.
 */
const CWD_PROBE = `[ -e /proc/self/cwd ] || exec lsof -a -d cwd -Fpn
for p in /proc/[0-9]*; do [ -O "$p" ] && set -- "$@" "$p/cwd"; done
[ "$#" -gt 0 ] || { echo "no process of this user is listed in /proc" >&2; exit 2; }
LC_ALL=C exec find "$@" -maxdepth 0 '(' -uid "$(id -u)" -printf '%h\\t%l\\n' -o -printf 'hidden %h\\n' ')'`;

export type CwdAnswer = { pids: string[] } | { unknown: string };

/** `ProbeRun` that does not block the caller while the probe runs. */
export type AsyncProbeRun = (
  argv: string[],
  cwd?: string,
  /** The seconds this one read may take; the probe's own bound when absent. */
  timeoutSec?: number,
) => Promise<RunResult>;

/** What stops a scan: a signal that ends it and the one deadline all its reads share. */
export type ScanBounds = {
  signal?: AbortSignal | undefined;
  /** The whole scan's allowance in milliseconds, shared by the listing and every status read. */
  deadlineMs?: number | undefined;
};

const LSOF_C_ESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  "\\": 0x5c,
};

/**
 * lsof's name field with its escapes undone, read as UTF-8: `\xHH` bytes,
 * the C forms (`\t`, `\n`, `\\` and the like) and, when `caret`, `^X`
 * control notation. A `^` may also be a literal character of the name, so
 * the caller tries both readings.
 */
function unescapeLsof(name: string, caret: boolean): string {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < name.length; ) {
    const hex = /^\\x([0-9a-fA-F]{2})/.exec(name.slice(i, i + 4));
    const c = name[i + 1];
    const control = caret && name[i] === "^" ? name.charCodeAt(i + 1) : NaN;
    if (hex !== null) {
      bytes.push(Number.parseInt(hex[1] as string, 16));
      i += 4;
    } else if (name[i] === "\\" && c !== undefined && c in LSOF_C_ESCAPES) {
      bytes.push(LSOF_C_ESCAPES[c] as number);
      i += 2;
    } else if (control >= 0x40 && control <= 0x5f) {
      bytes.push(control - 0x40);
      i += 2;
    } else if (control === 0x3f) {
      bytes.push(0x7f);
      i += 2;
    } else {
      const point = name.codePointAt(i) as number;
      const char = String.fromCodePoint(point);
      bytes.push(...encoder.encode(char));
      i += char.length;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/**
 * Whether lsof gave only part of a name: it prints a filesystem name, ` -- `
 * and the components it could recover, which no path comparison can place.
 */
function incompleteLsof(name: string): boolean {
  return name.includes(" -- ");
}

/**
 * One process's working directory as a listing gave it: the names it may be
 * read as (`/proc` gives one, lsof's escaped field up to three), `unread`
 * when the kernel gave none, and `partial` for a name lsof gave only in part.
 */
interface CwdEntry {
  pid: string;
  names: string[];
  unread: boolean;
  partial: boolean;
}

/** The listing's entries, each name read once however many trees it is later asked about. */
function parseEntries(listing: string): CwdEntry[] {
  const entries: CwdEntry[] = [];
  let pid: string | null = null;
  for (const line of listing.split("\n")) {
    const proc = /^\/proc\/(\d+)\t(.*)$/.exec(line);
    if (proc !== null) {
      const [, id, cwd] = proc as unknown as [string, string, string];
      entries.push({
        pid: id,
        names: cwd === "" ? [] : [cwd],
        unread: cwd === "",
        partial: false,
      });
      continue;
    }
    if (line.startsWith("p")) pid = line.slice(1);
    else if (line.startsWith("n") && pid !== null) {
      const name = line.slice(1);
      entries.push({
        pid,
        names: [name, unescapeLsof(name, false), unescapeLsof(name, true)],
        unread: false,
        partial: incompleteLsof(name),
      });
    }
  }
  return entries;
}

/** The entries' pids working under any name of the tree, unreadable pids and partial names. */
function readEntries(
  entries: CwdEntry[],
  tops: readonly string[],
  within: (cwd: string, top: string) => boolean = inside,
): { pids: string[]; unread: string[]; partial: string[] } {
  const pids: string[] = [];
  const unread: string[] = [];
  const partial: string[] = [];
  for (const entry of entries) {
    if (entry.unread) unread.push(entry.pid);
    else if (entry.names.some((name) => tops.some((top) => within(name, top))))
      pids.push(entry.pid);
    else if (entry.partial) partial.push(entry.names[0] as string);
  }
  return { pids: [...new Set(pids)], unread, partial };
}

/** The listing's pids working in `top`, the pids whose directory it could not read and the names lsof gave only in part. */
export function parseCwdListing(
  listing: string,
  top: string,
): { pids: string[]; unread: string[]; partial: string[] } {
  return readEntries(parseEntries(listing), [top]);
}

/** Why a process's working directory is unknown when the kernel cannot return its path. */
const tooLongCwd = (pid: string): string =>
  `process ${pid}'s working directory path is too long to read`;

/**
 * Sort the probe's error lines: a process that vanished is nothing, one
 * denied is a pid to look at, one whose path is too long for the kernel to
 * return refuses the listing and names that process, a mount `lsof` could
 * not stat is one to compare with the tree asked about, anything else is the
 * line that makes the listing incomplete.
 */
function sortCwdErrors(
  stderr: string,
): { denied: string[]; mounts: string[] } | { unknown: string } {
  const denied: string[] = [];
  const { mounts, rest } = readMountWarnings(stderr);
  for (const line of rest) {
    const pid = /\/proc\/(\d+)/.exec(line)?.[1];
    if (pid !== undefined && /No such (?:file or directory|process)/.test(line))
      continue;
    if (pid !== undefined && /Permission denied/.test(line)) {
      denied.push(pid);
      continue;
    }
    if (pid !== undefined && /File name too long/.test(line))
      return { unknown: tooLongCwd(pid) };
    return { unknown: line.trim() };
  }
  return { denied, mounts };
}

/**
 * Reads `/proc/self/status` and `/proc/<pid>/status` for every pid argument in
 * one shell invocation without spawning `cat` or any child process inside the
 * loop. Emits only `CapPrm:` and `NStgid:` lines per section with an explicit
 * return code (`0` read, `1` vanished, `2` exists but unreadable).
 * Run as `sh -c <probe> sh <pid>...`.
 */
const STATUS_PROBE = `read_proc_status() {
  f=$1
  seen=0
  if {
    while IFS= read -r line || [ -n "$line" ]; do
      seen=1
      case "$line" in
        CapPrm:*|NStgid:*) printf '%s\\n' "$line" ;;
      esac
    done
  } 2>/dev/null < "$f"; then
    [ "$seen" = 1 ] && return 0
  fi
  [ -e "$f" ] && return 2 || return 1
}
printf '==self==\\n'
read_proc_status /proc/self/status
printf '==rc:%s==\\n' "$?"
for p do
  printf '==pid:%s==\\n' "$p"
  read_proc_status "/proc/$p/status"
  printf '==rc:%s==\\n' "$?"
done
exit 0`;

const STATUS_CHUNK = 256;

interface ParsedStatusSection {
  lines: string[];
  rc: number | null;
}

const unreadableCwd = (pid: string): string =>
  `process ${pid}'s working directory cannot be read`;

/** What a process's status says of a working directory that cannot be read. */
type Judged = "outside" | "nested" | "ordinary" | { unclassified: string };

/**
 * Whether the process whose `/proc/<pid>/status` text was read may still be in
 * the tree: `nested` when it runs in a nested PID namespace (more than one pid
 * on `NStgid:`, a container's), so its mounts decide, `outside` when it holds
 * permitted capabilities its owner lacks (a non-zero `CapPrm`), `ordinary`
 * when it is a process of the probe's own PID namespace with none. A status
 * that names no namespace is the reason it cannot be told.
 */
function judgeStatusText(pid: string, text: string): Judged {
  if (/^NStgid:[ \t]*\d+(?:[ \t]+\d+)+[ \t]*$/m.test(text)) return "nested";
  const permitted = /^CapPrm:\s*([0-9a-f]+)$/m.exec(text)?.[1];
  if (permitted !== undefined && /[1-9a-f]/.test(permitted)) return "outside";
  if (/^NStgid:[ \t]*\d+[ \t]*$/m.test(text)) return "ordinary";
  return { unclassified: unreadableCwd(pid) };
}

function parseStatusSections(stdout: string): Map<string, ParsedStatusSection> {
  const sections = new Map<string, ParsedStatusSection>();
  let current: ParsedStatusSection | null = null;
  for (const line of stdout.split("\n")) {
    if (line === "==self==") {
      current = { lines: [], rc: null };
      sections.set("self", current);
      continue;
    }
    const pidMatch = /^==pid:(\d+)==$/.exec(line);
    if (pidMatch !== null) {
      current = { lines: [], rc: null };
      sections.set(pidMatch[1] as string, current);
      continue;
    }
    const rcMatch = /^==rc:(\d+)==$/.exec(line);
    if (rcMatch !== null && current !== null) {
      current.rc = Number(rcMatch[1]);
      current = null;
      continue;
    }
    if (current !== null) current.lines.push(line);
  }
  return sections;
}

function judgePidSection(
  pid: string,
  entry: ParsedStatusSection | undefined,
): Judged {
  if (entry?.rc === 1) return "outside";
  if (entry?.rc !== 0)
    return {
      unclassified: `process ${pid}'s working directory and status cannot be read`,
    };
  return judgeStatusText(pid, entry.lines.join("\n"));
}

/**
 * What the unreadable processes come to: the first reason one may be in any
 * tree (`blocked`), the first reason it cannot be told whether one is a
 * container's (`unclassified`, a reason to block too), the pids their
 * mounts decide on, and the pids of the probe's own PID namespace that block
 * unless they prove to be exiting (`ordinary`).
 */
interface StatusJudgement {
  blocked: string | null;
  unclassified: string | null;
  nested: string[];
  ordinary: string[];
}

/**
 * Parse one batched `STATUS_PROBE` run. `blocked` is `null` when `/proc` is
 * the probe's own namespace and every listed pid either vanished, holds
 * capabilities, runs in a nested PID namespace (`nested`) or is an ordinary
 * process, one among `hidden` passed over and any other in `ordinary`.
 */
function judgeStatusBatch(
  pids: readonly string[],
  hidden: ReadonlySet<string>,
  result: RunResult,
): StatusJudgement {
  const sections = parseStatusSections(result.stdout);
  const own = sections.get("self");
  if (
    result.status !== 0 ||
    own?.rc !== 0 ||
    !/^NStgid:[ \t]*\d+[ \t]*$/m.test(own.lines.join("\n"))
  ) {
    const why = "the /proc mounted here is not the probe's own PID namespace's";
    return { blocked: why, unclassified: why, nested: [], ordinary: [] };
  }
  const judgement: StatusJudgement = {
    blocked: null,
    unclassified: null,
    nested: [],
    ordinary: [],
  };
  for (const pid of pids) {
    const judged = judgePidSection(pid, sections.get(pid));
    if (judged === "nested") judgement.nested.push(pid);
    else if (judged === "ordinary") {
      if (!hidden.has(pid)) judgement.ordinary.push(pid);
    } else if (judged !== "outside") {
      judgement.unclassified ??= judged.unclassified;
      judgement.blocked ??= judged.unclassified;
    }
  }
  return judgement;
}

/**
 * Why the `ordinary` processes block: the first that did not prove, to the
 * mount probe whose run is `result`, to have exited or to have released its
 * working directory in every thread. Such a process still lists, with a
 * status that reads like a live one's, until it is reaped.
 */
function ordinaryAnswer(
  ordinary: readonly string[],
  result: RunResult,
): string | null {
  const exited = exitedPids(result);
  const live = ordinary.find((pid) => !exited.has(pid));
  return live === undefined ? null : unreadableCwd(live);
}

function statusChunks(unreadable: ReadonlySet<string>): string[][] {
  const pids = [...unreadable];
  const chunks: string[][] = [];
  for (let i = 0; i < pids.length; i += STATUS_CHUNK)
    chunks.push(pids.slice(i, i + STATUS_CHUNK));
  return chunks;
}

/** What one listing gave: its entries, every pid whose directory it could not read, those of them listed as hidden, and the mounts `lsof` could not stat. */
interface Probed {
  entries: CwdEntry[];
  unreadable: Set<string>;
  hidden: Set<string>;
  mounts: string[];
}

/** The probe's listing, or why it is no answer. */
function readProbe(listed: RunResult): { unknown: string } | Probed {
  // An empty listing is no answer: it always holds the probe's own process.
  if ((listed.status !== 0 && listed.status !== 1) || listed.stdout === "")
    return {
      unknown: `the process listing failed (exit ${listed.status}): ${listed.stderr.trim() || "no output"}`,
    };
  const errors = sortCwdErrors(listed.stderr);
  if ("unknown" in errors) return { unknown: errors.unknown };
  const entries = parseEntries(listed.stdout);
  const unread = entries.filter((e) => e.unread).map((e) => e.pid);
  const hidden = new Set(
    [...listed.stdout.matchAll(/^hidden \/proc\/(\d+)$/gm)].map(
      ([, pid]) => pid as string,
    ),
  );
  return {
    entries,
    unreadable: new Set([...errors.denied, ...unread, ...hidden]),
    hidden,
    mounts: errors.mounts,
  };
}

const partialAnswer = (name: string): CwdAnswer => ({
  unknown: `lsof gave only part of a working directory's name (${name})`,
});

/**
 * Prints its argument with every symbolic link in it resolved, as the host's
 * own `cd -P` resolves it; `ls` says in fixed words when there is no such
 * directory, which a shell's `cd` need not.
 */
const RESOLVE_PROBE =
  'cd -P -- "$1" && pwd -P || { LC_ALL=C ls -d -- "$1" >/dev/null; exit 1; }';

/**
 * `top` as given and as resolved on the host the probe runs on, or why it
 * cannot be resolved: a mount is listed by its real name, while `top` may
 * reach it through a symbolic link.
 */
function treeNames(
  run: ProbeRun,
  top: string,
): { names: string[] } | { unresolved: string } {
  const resolved = run(["sh", "-c", RESOLVE_PROBE, "resolve", top], "/");
  const name = resolved.stdout.replace(/\r?\n$/, "");
  if (resolved.status !== 0 || !name.startsWith("/") || name.includes("\n"))
    return {
      unresolved: resolved.stderr.trim() || `exit ${resolved.status}`,
    };
  return { names: name === top ? [top] : [top, name] };
}

/**
 * Why the tree has no answer when `lsof` could not stat one of `mounts` that
 * holds it or lies inside it. `names` are the tree as given and as resolved
 * on the probed host; with none, any warning is no answer, since a mount
 * cannot be compared with the tree's real name.
 */
function mountAnswer(
  mounts: readonly string[],
  names: readonly string[] | null,
): { unknown: string } | null {
  if (mounts.length === 0) return null;
  if (names === null)
    return {
      unknown: `lsof could not stat the file system at ${mounts[0] as string} and the tree's resolved name is unknown`,
    };
  const mount = relatedMount(mounts, names);
  return mount === undefined
    ? null
    : { unknown: `lsof could not stat the file system at ${mount}` };
}

/** Names safe to compare after accounting for the mounts that lsof could not stat. */
function cwdTreeNames(run: ProbeRun, top: string, mounts: readonly string[]) {
  if (mounts.length === 0) return { names: [top] };
  const tree = treeNames(run, top);
  if ("unresolved" in tree)
    return {
      unknown: `lsof could not stat a file system and ${top} cannot be resolved to compare with it: ${tree.unresolved}`,
    };
  return mountAnswer(mounts, tree.names) ?? tree;
}

/**
 * Why a process set aside may work in `top`. One that cannot be resolved is no
 * answer, even when it is gone: a container may still mount it, by a real
 * name the name given need not show.
 */
function setAsideAnswer(
  run: ProbeRun,
  top: string,
  nested: NestedMounts[],
): { unknown: string } | null {
  if (!showsMounts(nested)) return null;
  const tree = treeNames(run, top);
  if ("names" in tree) return nestedAnswer(nested, tree.names);
  return {
    unknown: `a process of a nested PID namespace cannot be read and ${top} cannot be resolved to compare with its mounts: ${tree.unresolved}`,
  };
}

/**
 * Why the pids in `unreadable` leave `top` without an answer: one that is not
 * a pid, one whose status says it may still be in the tree, or one of a
 * nested PID namespace whose mounts show the tree. `null` when none does.
 */
function unreadableAnswer(
  run: ProbeRun,
  { unreadable, hidden }: Probed,
  top: string,
): { unknown: string } | null {
  for (const pid of unreadable) {
    if (!/^\d+$/.test(pid))
      return {
        unknown: `process ${pid}'s working directory and status cannot be read`,
      };
  }
  const nested: NestedMounts[] = [];
  for (const chunk of statusChunks(unreadable)) {
    const judged = judgeStatusBatch(
      chunk,
      hidden,
      run(["sh", "-c", STATUS_PROBE, "sh", ...chunk], "/"),
    );
    if (judged.blocked !== null) return { unknown: judged.blocked };
    if (judged.ordinary.length > 0) {
      const live = ordinaryAnswer(
        judged.ordinary,
        run(mountsArgv(judged.ordinary), "/"),
      );
      if (live !== null) return { unknown: live };
    }
    if (judged.nested.length === 0) continue;
    const mounts = readNestedMounts(
      judged.nested,
      run(mountsArgv(judged.nested), "/"),
    );
    if ("unknown" in mounts) return mounts;
    nested.push(mounts);
  }
  return setAsideAnswer(run, top, nested);
}

/** The scan a Windows listing makes: its entries compared as Windows compares paths. */
function windowsScan(listing: WindowsCwdListing): CwdScan {
  if ("unknown" in listing) return listing;
  return {
    entries: listing.entries.map(({ pid, path }) => ({
      pid,
      names: [path],
      unread: false,
      partial: false,
    })),
    mounts: [],
    blocked: listing.blocked,
    unclassified: null,
    nested: [],
    windows: true,
  };
}

/** The pids of this user's processes working in `top`, or why that cannot be told; `platform` picks the listing. */
export function cwdHolders(
  run: ProbeRun,
  top: string,
  platform: NodeJS.Platform = process.platform,
): CwdAnswer {
  if (platform === "win32")
    return holdersIn(
      windowsScan(
        readWindowsCwdListing(run(windowsCwdArgv(), windowsSystemRoot())),
      ),
      top,
    );
  const probed = readProbe(run(["sh", "-c", CWD_PROBE], "/"));
  if ("unknown" in probed) return probed;
  const tree = cwdTreeNames(run, top, probed.mounts);
  if ("unknown" in tree) return tree;
  const { pids, partial } = readEntries(probed.entries, tree.names);
  if (partial.length > 0) return partialAnswer(partial[0] as string);
  const blocked = unreadableAnswer(run, probed, top);
  if (blocked !== null) return blocked;
  return { pids };
}

/**
 * Prints each pid among its arguments, after the first two, whose environment
 * holds the first argument as a whole entry, whose controlling terminal
 * (field 7 of `/proc/<pid>/stat`) is none and which started no later than the
 * second argument (seconds since the epoch, from its start time in field 22
 * and the boot time in `/proc/stat`); prints nothing on a host without
 * `/proc`. Run as `sh -c <probe> sh <entry> <latest-start> <pid>...`.
 */
const DETACHED_CARRIER_PROBE = `[ -e /proc/self/environ ] || exit 0
entry=$1
latest=$2
shift 2
hz=$(getconf CLK_TCK 2>/dev/null || echo 100)
boot=$(awk '$1 == "btime" { print $2 }' /proc/stat 2>/dev/null)
[ -n "$boot" ] || exit 0
for p do
  tr '\\0' '\\n' < "/proc/$p/environ" 2>/dev/null | grep -qxF -e "$entry" || continue
  fields=$(awk '{ s = $0; sub(/.*\\) /, "", s); split(s, f, " "); print f[5], f[20] }' "/proc/$p/stat" 2>/dev/null)
  tty=\${fields%% *}
  started=\${fields##* }
  [ "$tty" = 0 ] || continue
  [ -n "$started" ] || continue
  [ $((boot + started / hz)) -le "$latest" ] && printf '%s\\n' "$p"
done
exit 0`;

/**
 * The pids among `pids` that were started with the environment entry
 * `entry` (`NAME=value`), have no controlling terminal and started no later
 * than `latestStartSec` (seconds since the epoch), read from `/proc` in one
 * probe: a daemon keeps the environment it started with when it leaves its
 * process group or session, while a shell a person types into has a
 * terminal. The start bound keeps work a person started later, which
 * inherited the entry from such a daemon, out of the answer. A process whose
 * environment or status cannot be read (a host without `/proc`, a process
 * that ended or one its owner may not inspect) is not among them, and
 * neither is any when the probe fails.
 */
export async function detachedCarriers(
  run: AsyncProbeRun,
  pids: string[],
  entry: string,
  latestStartSec: number,
  platform: NodeJS.Platform = process.platform,
): Promise<Set<string>> {
  const numeric = pids.filter((pid) => /^\d+$/.test(pid));
  // Windows keeps no other process's environment where a probe may read it.
  if (numeric.length === 0 || platform === "win32") return new Set();
  const read = await run(
    [
      "sh",
      "-c",
      DETACHED_CARRIER_PROBE,
      "sh",
      entry,
      String(Math.floor(latestStartSec)),
      ...numeric,
    ],
    "/",
  );
  if (read.status !== 0) return new Set();
  return new Set(
    read.stdout.split("\n").filter((pid) => numeric.includes(pid)),
  );
}

/**
 * One scan of this user's processes' working directories, read once and
 * asked about any number of trees with `holdersIn`: the parsed listing, the
 * mounts `lsof` could not stat, the first reason a process whose directory
 * could not be read may still be in any tree (`blocked`), the first reason it
 * cannot be told whether one is a container's (`unclassified`) and the mounts
 * of the processes set aside (`nested`), or why the scan is no answer.
 * `windows` marks a Windows listing, whose paths compare as Windows compares
 * them.
 */
export type CwdScan =
  | {
      entries: CwdEntry[];
      mounts: string[];
      blocked: string | null;
      unclassified: string | null;
      nested: SetAside;
      windows?: true;
    }
  | { unknown: string };

/** Why one batch blocks the scan, its ordinary processes asked whether they are exiting; an object when that read was stopped. */
async function batchBlocked(
  { blocked, ordinary }: StatusJudgement,
  ask: (argv: string[]) => Promise<RunResult | { unknown: string }>,
): Promise<string | null | { unknown: string }> {
  if (blocked !== null || ordinary.length === 0) return blocked;
  const probed = await ask(mountsArgv(ordinary));
  return "unknown" in probed ? probed : ordinaryAnswer(ordinary, probed);
}

/** Why an unreadable process blocks the scan, if it does, and the mounts of those set aside: `/proc/self/status` and every denied pid read in batched shell probes. */
async function judgeUnreadable(
  { unreadable, hidden }: Probed,
  read: (argv: string[], cwd: string | undefined) => Promise<RunResult | null>,
  stopped: () => string | null,
): Promise<
  | { blocked: string | null; unclassified: string | null; nested: SetAside }
  | { unknown: string }
> {
  /** One read, unless the scan has been stopped before or during it. */
  const ask = async (
    argv: string[],
  ): Promise<RunResult | { unknown: string }> => {
    const why = stopped();
    if (why !== null) return { unknown: why };
    return (
      (await read(argv, "/")) ?? { unknown: "the process scan was stopped" }
    );
  };
  const pids = new Set([...unreadable].filter((pid) => /^\d+$/.test(pid)));
  const [odd] = [...unreadable].filter((pid) => !pids.has(pid));
  let unclassified =
    odd === undefined
      ? null
      : `process ${odd}'s working directory and status cannot be read`;
  let blocked = unclassified;
  const nested: NestedMounts[] = [];
  for (const chunk of statusChunks(pids)) {
    const result = await ask(["sh", "-c", STATUS_PROBE, "sh", ...chunk]);
    if ("unknown" in result) return result;
    const judged = judgeStatusBatch(chunk, hidden, result);
    const held = await batchBlocked(judged, ask);
    if (typeof held === "object" && held !== null) return held;
    blocked ??= held;
    unclassified ??= judged.unclassified;
    if (judged.nested.length === 0) continue;
    const listed = await ask(mountsArgv(judged.nested));
    if ("unknown" in listed) return listed;
    const mounts = readNestedMounts(judged.nested, listed);
    if ("unknown" in mounts) return { blocked, unclassified, nested: mounts };
    nested.push(mounts);
  }
  return { blocked, unclassified, nested };
}

/** Scan once, without blocking the caller; every error is judged as `cwdHolders` judges it, each denied process's status read once, all reads within one deadline and none started after `bounds.signal` fires; `platform` picks the listing. */
export async function scanCwds(
  run: AsyncProbeRun,
  bounds: ScanBounds = {},
  platform: NodeJS.Platform = process.platform,
): Promise<CwdScan> {
  const { signal, deadlineMs } = bounds;
  const end = deadlineMs === undefined ? null : currentMs() + deadlineMs;
  const stopped = (): string | null => {
    if (signal?.aborted) return "the process scan was stopped";
    return end !== null && currentMs() >= end
      ? "the process scan ran past its deadline"
      : null;
  };
  /** The seconds left for the next read, rounded up so a read is never given none. */
  const left = (): number | undefined =>
    end === null
      ? undefined
      : Math.max(1, Math.ceil((end - currentMs()) / 1000));
  /** One read, given up on the moment `signal` fires: the caller stops waiting for it. */
  const read = async (
    argv: string[],
    cwd: string | undefined,
  ): Promise<RunResult | null> => {
    const reading = run(argv, cwd, left());
    if (signal === undefined) return reading;
    let onAbort: () => void = () => undefined;
    const aborted = new Promise<null>((done) => {
      onAbort = () => done(null);
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([reading, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };
  const first = stopped();
  if (first !== null) return { unknown: first };
  if (platform === "win32") {
    const listed = await read(windowsCwdArgv(), windowsSystemRoot());
    if (listed === null) return { unknown: "the process scan was stopped" };
    const late = stopped();
    if (late !== null) return { unknown: late };
    return windowsScan(readWindowsCwdListing(listed));
  }
  const listing = await read(["sh", "-c", CWD_PROBE], "/");
  if (listing === null) return { unknown: "the process scan was stopped" };
  const probed = readProbe(listing);
  if ("unknown" in probed) return probed;
  const judged = await judgeUnreadable(probed, read, stopped);
  if ("unknown" in judged) return judged;
  // A read that finished past the allowance is no answer inside it.
  const last = stopped();
  if (last !== null) return { unknown: last };
  return { entries: probed.entries, mounts: probed.mounts, ...judged };
}

/**
 * What `cwdHolders` answers for `top`, from a scan made once. `resolved` is
 * `top` with its symbolic links resolved on the scanned host; without it, a
 * warning about any mount `lsof` could not stat, or a process set aside that
 * shows any mounts, leaves `top` without an answer.
 */
export function holdersIn(
  scan: CwdScan,
  top: string,
  resolved?: string,
): CwdAnswer {
  if ("unknown" in scan) return scan;
  const names = resolved === undefined ? null : [top, resolved];
  const hidden = mountAnswer(scan.mounts, names);
  if (hidden !== null) return hidden;
  const { pids, partial } =
    scan.windows === true
      ? readEntries(scan.entries, [windowsTreeName(top)], insideWindows)
      : readEntries(scan.entries, names ?? [top]);
  if (partial.length > 0) return partialAnswer(partial[0] as string);
  if (scan.blocked !== null) return { unknown: scan.blocked };
  if (names === null && showsMounts(scan.nested))
    return {
      unknown: `a process of a nested PID namespace cannot be read and the resolved name of ${top} is unknown`,
    };
  return nestedAnswer(scan.nested, names ?? [top]) ?? { pids };
}

/**
 * Why a process set aside may work in the tree `names` name (as given and as
 * resolved), or `null` when none may: for a caller whose own listing finds
 * the holders but passes over a process it cannot read. An unreadable process
 * known to be of the probe's own PID namespace is no reason here; one that
 * cannot be told from a container's is. A host without `/proc` sets no
 * process aside.
 */
export async function setAsideHolder(
  run: AsyncProbeRun,
  names: readonly string[],
  bounds: ScanBounds = {},
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  if (platform !== "linux") return null;
  const scan = await scanCwds(run, bounds, platform);
  if ("unknown" in scan) return scan.unknown;
  if (scan.unclassified !== null) return scan.unclassified;
  return nestedAnswer(scan.nested, names)?.unknown ?? null;
}
