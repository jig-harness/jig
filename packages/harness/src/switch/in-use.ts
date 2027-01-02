// Scope: which release folders a process still runs from. `jig`, its guard,
// the dispatcher and an agent's sandbox each name the folder in their program,
// their arguments or their working directory. When that cannot be told for a
// process of this user, every folder counts as used: a folder that stays too
// long costs some space, and one that goes too early ends a run.
import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { errorName } from "../refusal.ts";

const GONE = ["ENOENT", "ESRCH"];
const HIDDEN = ["EACCES", "EPERM"];

/** What a link of `/proc` leads to; nothing for a process that is gone or keeps it to itself. */
function linkOf(path: string): string {
  try {
    return readlinkSync(path);
  } catch (error) {
    if ([...GONE, ...HIDDEN].includes(errorName(error))) return "";
    throw error;
  }
}

/** One process of this user: its number, and its program, folder and arguments in one text. */
export interface RunningProcess {
  readonly pid: number;
  readonly command: string;
}

/** What each process of this user runs. Throws when one cannot be read. */
function fromProc(uid: number | undefined): RunningProcess[] {
  return readdirSync("/proc").flatMap((pid) => {
    if (!/^\d+$/.test(pid)) return [];
    try {
      if (uid !== undefined && statSync(`/proc/${pid}`).uid !== uid) return [];
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      return [
        {
          pid: Number(pid),
          command: [
            linkOf(`/proc/${pid}/exe`),
            linkOf(`/proc/${pid}/cwd`),
            ...command.split("\0"),
          ].join("\n"),
        },
      ];
    } catch (error) {
      if (GONE.includes(errorName(error))) return [];
      throw error;
    }
  });
}

function fromPs(): RunningProcess[] | undefined {
  const listed = spawnSync("/bin/ps", ["-axww", "-o", "pid=,command="], {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 64 << 20,
  });
  if (listed.error !== undefined) throw listed.error;
  if (listed.status !== 0) return undefined;
  return listed.stdout.split("\n").map((line) => ({
    pid: Number.parseInt(line, 10),
    command: line,
  }));
}

/** What this user's processes run; `undefined` when it cannot be told. */
export function runningProcesses(): readonly RunningProcess[] | undefined {
  let found: readonly RunningProcess[] | undefined;
  let why = "ps failed";
  try {
    found =
      process.platform === "linux" ? fromProc(process.getuid?.()) : fromPs();
  } catch (error) {
    why = errorName(error);
  }
  if (found === undefined)
    process.stderr.write(
      `jig: which programs run cannot be told (${why}), so every release counts as used\n`,
    );
  return found;
}

/** The same, as texts. */
export const runningCommands = (): readonly string[] | undefined =>
  runningProcesses()?.map(({ command }) => command);

/** The folders of `folders` that nothing runs from. */
export function unusedFolders(
  folders: readonly string[],
  running: readonly string[] | undefined = folders.length === 0
    ? []
    : runningCommands(),
): string[] {
  return running === undefined
    ? []
    : folders.filter(
        (folder) => !running.some((command) => command.includes(folder)),
      );
}
