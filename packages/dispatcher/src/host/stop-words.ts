// Scope: how a person stops the dispatcher that holds a lock, and starts it
// again. Linux names the process that has the lock and the unit that process is
// in, so the words are commands to copy. Elsewhere they say how to find it.
import { readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { swallow } from "../../../../plugin/shared/errors.ts";

/** What the kernel's list says of the lock on `path`: the process that has it. */
function holderOf(path: string): number | undefined {
  const { ino } = statSync(path);
  for (const line of readFileSync("/proc/locks", "utf8").split("\n")) {
    const found = /\sPOSIX\s.*\sWRITE\s+(\d+)\s+\S+:(\d+)\s/.exec(line);
    if (!found || Number(found[2]) !== ino) continue;
    const pid = Number(found[1]);
    // Another disk can have a file of the same number.
    if (pid > 1 && mayHold(pid, path)) return pid;
  }
  return undefined;
}

/** Whether the process has `path` open, or keeps that to itself. */
function mayHold(pid: number, path: string): boolean {
  const folder = `/proc/${pid}/fd`;
  try {
    return readdirSync(folder).some(
      (name) => readlinkSync(`${folder}/${name}`) === path,
    );
  } catch (error) {
    swallow(error, "another account's process keeps its files to itself");
    return statSync(`/proc/${pid}`, { throwIfNoEntry: false }) !== undefined;
  }
}

const quoted = (word: string): string =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/** The `systemctl` of the manager that started the process, and its unit. */
function unitOf(
  groups: string,
  own: number,
): { systemctl: string; unit: string } | undefined {
  const path = groups.split("\n").find((line) => line.startsWith("0::"));
  const names = path?.split("/") ?? [];
  const unit = names
    .filter((name) => name.endsWith(".service") && !name.startsWith("user@"))
    .at(-1);
  if (unit === undefined) return undefined;
  const user = names
    .map((name) => /^user@(\d+)\.service$/.exec(name)?.[1])
    .find((uid) => uid !== undefined);
  return {
    systemctl:
      user === undefined
        ? "sudo systemctl"
        : Number(user) === own
          ? "systemctl --user"
          : `sudo -u '#${user}' XDG_RUNTIME_DIR=/run/user/${user} systemctl --user`,
    unit: quoted(unit),
  };
}

/** The sentence for the process `pid`, whose groups are `groups` and owner is `uid`. */
export function wordsFor(
  pid: number,
  uid: number,
  groups: string,
  own: number,
): string {
  const found = unitOf(groups, own);
  if (found === undefined)
    return `stop it with \`${uid === own ? "" : "sudo "}kill ${pid}\`, and start it again as you did before`;
  const { systemctl, unit } = found;
  return `stop it with \`${systemctl} stop ${unit}\`, and start it again with \`${systemctl} start ${unit}\``;
}

/** How the dispatcher that holds the lock at `path` is stopped. */
export function howToStop(path: string): string {
  try {
    if (process.platform === "linux") {
      const pid = holderOf(path);
      if (pid !== undefined)
        return wordsFor(
          pid,
          statSync(`/proc/${pid}`).uid,
          readFileSync(`/proc/${pid}/cgroup`, "utf8"),
          userInfo().uid,
        );
    }
  } catch (error) {
    swallow(error, "the process may have ended since; the next try says more");
  }
  return `\`lsof ${quoted(path)}\` names its process: stop the service that runs it, or end it with \`kill <its number>\``;
}
