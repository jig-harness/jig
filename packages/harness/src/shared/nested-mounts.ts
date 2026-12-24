/**
 * Whether a process of a nested PID namespace (a container's), whose working
 * directory the kernel hides from its owner, may work in a tree all the
 * same: its mounts say so. `/proc/<pid>/mountinfo` stays readable where the
 * working directory is not (and every thread's table that opens is read
 * where the leader's has gone as it exits), and names each mount's source as a device
 * and a directory on it, so a tree bound into a container is recognized
 * wherever the container mounts it. The tree gets the same kind of name from
 * the probe's own mounts.
 */
import type { RunResult } from "./orca-workspace/runner.ts";
import { inside } from "./lsof-mounts.ts";

/** One line of a `mountinfo` file: `root` is the directory of the file system on `device` that is mounted at `point`. */
interface Mount {
  id: string;
  parent: string;
  device: string;
  root: string;
  point: string;
}

/** The probe's own mounts, and those of each process set aside. */
export interface NestedMounts {
  own: Mount[];
  processes: { pid: string; mounts: Mount[] }[];
}

/** The mounts of every process set aside, one entry for each batch read, or why they cannot be told. */
export type SetAside = readonly NestedMounts[] | { unknown: string };

/**
 * Prints the first five fields of each `mountinfo` line of the probe itself
 * and of every pid argument, each section closed by a return code (`0` read,
 * `1` exited, or every thread exiting with its own mount table released,
 * `2` unreadable without proof of exit). When the process's own table is
 * refused because its leader has begun to exit, every thread's table that
 * opens is printed instead. Run as `sh -c <probe> mounts <pid>...`.
 */
const MOUNT_PROBE = `read_mounts() {
  if {
    while read -r id parent device root point rest; do
      printf '%s %s %s %s %s\\n' "$id" "$parent" "$device" "$root" "$point"
    done
  } 2>/dev/null < "$1"; then
    return 0
  fi
  return 2
}
pid_gone() {
  # An unreadable /proc entry alone does not establish that the PID is gone.
  case "$(LC_ALL=C kill -0 "$1" 2>&1)" in
    *" No such process") return 0 ;;
    *) return 1 ;;
  esac
}
lone_zombie() {
  state=
  threads=
  {
    while read -r field value rest; do
      case "$field" in
        State:) state=$value ;;
        Threads:) threads=$value; break ;;
      esac
    done
  } 2>/dev/null < "/proc/$1/status"
  # A zombie leader can still have live threads that hold the mounts.
  [ "$state" = Z ] && [ "$threads" = 1 ]
}
released_table() {
  # The thread's own mount table is refused because its mount namespace is
  # gone (EINVAL), or its working directory or the thread itself is (ENOENT;
  # dash words it "No such file"). Any other refusal (a denial, exhausted
  # descriptors) proves nothing, and neither does a table that opens.
  why=$(LC_ALL=C; { :; } 2>&1 < "$1/mountinfo") && return 1
  case "$why" in
    *": Invalid argument" | *": No such file" | *": No such file or directory") return 0 ;;
  esac
  return 1
}
leader_exiting() {
  # The leader's own task has begun to exit (PF_EXITING, 0x4 in the flags
  # field of its stat): only then does a refused process mount table mean its
  # mounts are being released, not denied.
  pid=$1
  line=
  { read -r line; } 2>/dev/null < "/proc/$pid/task/$pid/stat" || line=
  [ -n "$line" ] || return 1
  set -f
  set -- \${line##*) }
  set +f
  case "\${7:-}" in ''|*[!0-9]*) return 1 ;; esac
  [ "$(( $7 & 4 ))" -ne 0 ]
}
live_mounts() {
  # The leader's own mount table is released before the group is gone, while
  # another thread may still run with the process's mounts. A thread may
  # unshare its own mount namespace, so print every thread's table that
  # opens, exiting or not: it is a true reading of the mounts that thread
  # holds. A table refused as released_table names belongs to a thread past
  # its working directory and namespaces, or gone since its stat was read,
  # which holds nothing; any other refusal, or a stat that cannot be read,
  # leaves the process unread.
  pid=$1
  leader_exiting "$pid" || return 1
  found=
  for task in "/proc/$pid/task/"*; do
    line=
    { read -r line; } 2>/dev/null < "$task/stat" || line=
    if [ -z "$line" ]; then
      [ -e "$task" ] && return 1
      continue
    fi
    if read_mounts "$task/mountinfo"; then
      found=1
    else
      released_table "$task" || return 1
    fi
  done
  [ -n "$found" ]
}
released_threads() {
  # Prints the threads listed under task/, failing unless each has begun to
  # exit (PF_EXITING, 0x4 in the flags field of its stat) and its own mount
  # table is refused as released_table names. A thread gone since the
  # listing is passed over; one whose stat cannot be read proves nothing.
  for task in "/proc/$1/task/"*; do
    line=
    { read -r line; } 2>/dev/null < "$task/stat" || line=
    if [ -z "$line" ]; then
      [ -e "$task" ] && return 1
      continue
    fi
    set -f
    set -- \${line##*) }
    set +f
    case "\${7:-}" in ''|*[!0-9]*) return 1 ;; esac
    [ "$(( $7 & 4 ))" -ne 0 ] || return 1
    released_table "$task" || return 1
    printf '%s ' "\${task##*/}"
  done
}
all_released() {
  # Every thread has released its working directory and files: the kernel
  # drops both before the mount namespace, so such a process holds nothing
  # in any tree, though it is not a zombie yet (a sandbox's process waiting
  # for its namespace to empty, say). A thread that has begun to exit can
  # start no other, so a second listing that names a thread the first did
  # not (one started meanwhile), or a thread that no longer reads as
  # released (an exec handing a live thread the leader's id), is no proof,
  # and neither is a second listing that names no thread while the PID
  # still answers.
  first=$(released_threads "$1") || return 1
  [ -n "$first" ] || return 1
  second=$(released_threads "$1") || return 1
  [ -n "$second" ] || pid_gone "$1" || return 1
  for tid in $second; do
    case " $first" in *" $tid "*) ;; *) return 1 ;; esac
  done
}
exited() {
  # kill -0 succeeds for zombies and exiting processes. Read the status after
  # each PID check, and give a process exiting during the first pair one more
  # inspection.
  pid_gone "$1" || lone_zombie "$1" || all_released "$1" ||
    pid_gone "$1" || lone_zombie "$1"
}
printf '==self==\\n'
read_mounts /proc/self/mountinfo
printf '==rc:%s==\\n' "$?"
for p do
  printf '==pid:%s==\\n' "$p"
  if read_mounts "/proc/$p/mountinfo"; then rc=0
  elif live_mounts "$p"; then rc=0
  elif exited "$p"; then rc=1
  else rc=2
  fi
  printf '==rc:%s==\\n' "$rc"
done
exit 0`;

/** The command that reads the mounts of `pids`, and the probe's own. */
export function mountsArgv(pids: readonly string[]): string[] {
  return ["sh", "-c", MOUNT_PROBE, "mounts", ...pids];
}

/** A `mountinfo` path with its octal escapes (space, tab, newline, backslash) undone. */
function unescapeMount(path: string): string {
  return path.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

/** The mounts one section lists, or `null` when a line is no mount. */
function parseMounts(lines: readonly string[]): Mount[] | null {
  const mounts: Mount[] = [];
  for (const line of lines) {
    const [id, parent, device, root, point] = line.split(" ");
    if (!id || !parent || !device || !root || !point) return null;
    mounts.push({
      id,
      parent,
      device,
      root: unescapeMount(root),
      point: unescapeMount(point),
    });
  }
  return mounts;
}

/** The pids one `mountsArgv` run proved exited, or exiting with every thread's working directory released; none when the run failed. */
export function exitedPids(result: RunResult): Set<string> {
  if (result.status !== 0) return new Set();
  const gone = /^==pid:(\d+)==\n==rc:1==$/gm;
  return new Set(
    [...result.stdout.matchAll(gone)].map(([, pid]) => pid as string),
  );
}

/**
 * What one `mountsArgv` run read, a process that vanished left out, or why
 * it is no answer.
 */
export function readNestedMounts(
  pids: readonly string[],
  result: RunResult,
): NestedMounts | { unknown: string } {
  const sections = new Map<string, { mounts: Mount[] | null; rc: string }>();
  const section = /^==(?:pid:)?(self|\d+)==\n((?:[^=].*\n)*)==rc:(\d)==$/gm;
  for (const [, name, body, rc] of result.stdout.matchAll(section))
    sections.set(name as string, {
      mounts: parseMounts((body as string).split("\n").slice(0, -1)),
      rc: rc as string,
    });
  const own = sections.get("self");
  if (result.status !== 0 || own?.rc !== "0" || own.mounts === null)
    return { unknown: "the probe's own mounts cannot be read" };
  const processes: NestedMounts["processes"] = [];
  for (const pid of pids) {
    const read = sections.get(pid);
    if (read?.rc === "1") continue;
    if (read?.rc !== "0" || read.mounts === null)
      return {
        unknown: `process ${pid}'s working directory and mounts cannot be read`,
      };
    processes.push({ pid, mounts: read.mounts });
  }
  return { own: own.mounts, processes };
}

/**
 * The mount of `own` that `path` is on. Mounts form a tree, and one laid
 * over an ancestor directory hides those made below it earlier, so the walk
 * starts at the root mount and at each step takes the child nearest the
 * root: a child further down with the same parent is hidden by it.
 */
function mountOf(own: readonly Mount[], path: string): Mount | undefined {
  const covering = own
    .filter((mount) => inside(path, mount.point))
    .sort((a, b) => a.point.length - b.point.length);
  const ids = new Set(own.map((mount) => mount.id));
  let current = covering.find((mount) => !ids.has(mount.parent));
  for (let left = covering.length; left > 0; left--) {
    const child = covering.find(
      (mount) => mount.parent === current?.id && mount !== current,
    );
    if (child === undefined) break;
    current = child;
  }
  return current;
}

/** Where a tree's files are: directories on devices, its own and those mounted inside it. */
function placesOf(
  own: readonly Mount[],
  top: string,
): Pick<Mount, "device" | "root">[] | null {
  const mount = mountOf(own, top);
  if (mount === undefined) return null;
  const bare = (path: string) => (path === "/" ? "" : path);
  const below = bare(top).slice(bare(mount.point).length);
  return [
    {
      device: mount.device,
      root: `${bare(mount.root)}${below}` || "/",
    },
    ...own.filter((one) => one.point !== top && inside(one.point, top)),
  ];
}

/** Whether any process set aside may show a tree: its mounts are unknown, or it lists some. */
export function showsMounts(nested: SetAside): boolean {
  return (
    "unknown" in nested ||
    nested.some(({ processes }) =>
      processes.some(({ mounts }) => mounts.length > 0),
    )
  );
}

/**
 * Why a process set aside may work in the tree: one of its mounts shows the
 * tree, a directory holding it or one inside it. `null` when none does.
 * `names` are the tree as given and as resolved on the probed host.
 */
export function nestedAnswer(
  nested: SetAside,
  names: readonly string[],
): { unknown: string } | null {
  if ("unknown" in nested) return nested;
  for (const { own, processes } of nested) {
    if (processes.length === 0) continue;
    for (const top of names) {
      const places = placesOf(own, top);
      if (places === null)
        return { unknown: `the mount ${top} is on cannot be told` };
      const holder = processes.find(({ mounts }) =>
        mounts.some((mount) =>
          places.some(
            ({ device, root }) =>
              device === mount.device &&
              (inside(root, mount.root) || inside(mount.root, root)),
          ),
        ),
      );
      if (holder !== undefined)
        return {
          unknown: `process ${holder.pid} runs in a nested PID namespace that mounts ${top}, a directory holding it or one inside it, and its working directory cannot be read`,
        };
    }
  }
  return null;
}
