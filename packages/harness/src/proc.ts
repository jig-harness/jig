// Scope: what Linux's `/proc` says about a process: whether it is over, and
// the identity that tells it from a later process with the same number. A
// process number is used again, so an identity also holds the boot, the time
// the process started and the pid namespace its number belongs to.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { errorName } from "./refusal.ts";
import { closed, type Read, text, whole } from "./shape.ts";

/** What an operating system call gives, or undefined when the process is gone or not this user's to see. */
export function ifThere<T>(act: () => T): T | undefined {
  try {
    return act();
  } catch (error) {
    if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(errorName(error)))
      return undefined;
    throw error;
  }
}

/** A process's state letter and its start, in clock ticks after the boot; throws when it cannot be read. */
function readStat(pid: number | "self"): {
  readonly state: string;
  readonly startTicks: number;
  readonly group: number;
} {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  // The state follows the program's name, which may itself hold a parenthesis.
  const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return {
    state: after[0] ?? "",
    group: Number(after[2]),
    startTicks: Number(after[19]),
  };
}

const statOf = (pid: number) => ifThere(() => readStat(pid));

/** When a process started, which tells it from a later one with its number; undefined once it is gone. */
export const startOf = (pid: number): number | undefined =>
  statOf(pid)?.startTicks;

/** The members of a process group that `/proc` can still see. */
export const groupMembers = (group: number): number[] =>
  readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .map(Number)
    .filter((pid) => statOf(pid)?.group === group);

/** Whether a process group still has a member after its leader has ended. */
export const groupExists = (group: number): boolean =>
  groupMembers(group).length > 0;

/**
 * Whether the group the recorded leader `identity` led still belongs to the
 * attempt: the identity is from this boot and pid namespace, its number is
 * not init's, and either the leader still has its recorded start or no
 * process has its number while the group still has a member.
 */
export function groupSurvives(identity: ProcessIdentity): boolean {
  if (identity.pid <= 1) return false;
  if (identity.bootId !== bootId() || identity.pidNamespace !== pidNamespace())
    return false;
  const since = startOf(identity.pid);
  return since === undefined
    ? groupExists(identity.pid)
    : since === identity.startTicks;
}

/** Whether a process is done: gone, or only waiting for its parent to notice. */
export function isOver(pid: number): boolean {
  const state = statOf(pid)?.state;
  return state === undefined || state === "Z" || state === "X";
}

export const processIdentity = closed({
  pid: whole(1),
  bootId: text(/^[0-9a-f-]{36}$/),
  startTicks: whole(0),
  pidNamespace: text(/^pid:\[\d+\]$/),
});
export type ProcessIdentity = Read<typeof processIdentity>;

const bootId = (): string =>
  readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const pidNamespace = (): string => readlinkSync("/proc/self/ns/pid");

/** This process; throws where `/proc` does not say. */
export function thisProcess(): ProcessIdentity {
  return {
    pid: process.pid,
    bootId: bootId(),
    startTicks: readStat("self").startTicks,
    pidNamespace: pidNamespace(),
  };
}

/** Whether `identity` still runs; `hidden` when its pid namespace is not this one, so that nothing here can tell. */
export function standingOf(
  identity: ProcessIdentity,
): "running" | "gone" | "hidden" {
  if (identity.bootId !== bootId()) return "gone";
  if (identity.pidNamespace !== pidNamespace()) return "hidden";
  return statOf(identity.pid)?.startTicks === identity.startTicks &&
    !isOver(identity.pid)
    ? "running"
    : "gone";
}
