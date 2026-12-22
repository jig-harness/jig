import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { swallow } from "../../../plugin/shared/errors.ts";

/** Whether this host can tell which process tree holds a listening socket. */
export function listenerInspectionSupported(): boolean {
  return process.platform === "linux" || process.platform === "darwin";
}

/** Whether the process tree whose root leads process group `pgid` holds the
    TCP socket listening on `port`. A connection probe only says some process
    answers on the port; only the socket's own owner makes it this run's. */
export function ownsListener(pgid: number, port: number): boolean {
  if (process.platform === "linux") return linuxOwnsListener(pgid, port);
  if (process.platform === "darwin") return macOwnsListener(pgid, port);
  return false;
}

/** The inodes of the TCP sockets listening on `port` in this process's
    network namespace (Linux /proc/net/tcp format). */
function listeningInodes(port: number): Set<string> {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  const inodes = new Set<string>();
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (
        fields[3] === "0A" &&
        fields[1]?.endsWith(`:${hex}`) &&
        fields[9] !== undefined
      )
        inodes.add(fields[9]);
    }
  }
  return inodes;
}

/** The process group of process `pid`, or undefined when it is gone. */
function procGroup(pid: string): number | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    swallow(error, `process ${pid} has no readable /proc stat entry`);
    return undefined;
  }
  // The command name can hold spaces and parentheses; the fields after it
  // keep their positions (state, parent, process group).
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const group = fields[2];
  return group !== undefined && /^\d+$/.test(group) ? Number(group) : undefined;
}

/** Whether process `pid` holds one of `inodes` open as a socket. */
function procHoldsSocket(pid: string, inodes: ReadonlySet<string>): boolean {
  let fds: string[];
  try {
    fds = readdirSync(`/proc/${pid}/fd`);
  } catch (error) {
    swallow(error, `process ${pid} has no readable /proc fd entries`);
    return false;
  }
  return fds.some((fd) => {
    let target: string;
    try {
      target = readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch (error) {
      swallow(
        error,
        `the target of descriptor ${fd} of process ${pid} cannot be read`,
      );
      return false;
    }
    const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
    return inode !== undefined && inodes.has(inode);
  });
}

function linuxOwnsListener(pgid: number, port: number): boolean {
  const inodes = listeningInodes(port);
  if (inodes.size === 0) return false;
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch (error) {
    swallow(error, "the process table cannot be listed");
    return false;
  }
  return entries.some(
    (entry) =>
      /^\d+$/.test(entry) &&
      procGroup(entry) === pgid &&
      procHoldsSocket(entry, inodes),
  );
}

function macOwnsListener(pgid: number, port: number): boolean {
  const listed = Bun.spawnSync(
    ["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (listed.exitCode !== 0) {
    swallow(
      new Error(
        `lsof for port ${port} exited ${listed.exitCode}: ${listed.stderr.toString().trim()}`,
      ),
      "no process was listed as listening on the port",
    );
    return false;
  }
  return listed.stdout
    .toString()
    .split("\n")
    .map((pid) => pid.trim())
    .filter((pid) => pid !== "")
    .some((pid) => {
      const group = Bun.spawnSync(["ps", "-o", "pgid=", "-p", pid], {
        stdout: "pipe",
        stderr: "pipe",
      });
      if (group.exitCode !== 0) {
        swallow(
          new Error(
            `ps for process ${pid} exited ${group.exitCode}: ${group.stderr.toString().trim()}`,
          ),
          "the process group of a listener could not be read",
        );
        return false;
      }
      return Number(group.stdout.toString().trim()) === pgid;
    });
}
