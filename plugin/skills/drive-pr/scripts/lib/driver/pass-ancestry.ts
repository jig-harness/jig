/** Linux process identities used to narrow a pass's unreadable candidates. */
import { readFileSync } from "node:fs";
import { swallow } from "../../../../../shared/errors.ts";

export function procFile(dir: string, file: string): string | null {
  try {
    return readFileSync(`${dir}/${file}`, "utf8");
  } catch (error) {
    swallow(error, `/proc entry ${dir}/${file} could not be read`);
    return null;
  }
}

export function comparableTicks(start: string): number | undefined {
  if (!/^\d+$/.test(start)) return undefined;
  const ticks = Number(start);
  return Number.isSafeInteger(ticks) ? ticks : undefined;
}

export function statOf(text: string) {
  // The command name may contain spaces and parentheses.
  const close = text.lastIndexOf(")");
  if (close === -1) return null;
  const fields = text
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const ppid = Number.parseInt(fields[1] ?? "", 10);
  const pgrp = Number.parseInt(fields[2] ?? "", 10);
  return fields[0] === undefined || !Number.isFinite(pgrp)
    ? null
    : { state: fields[0], ppid, pgrp, start: fields[19] ?? "" };
}

const MAX_ANCESTORS = 64;

type ProcStat = NonNullable<ReturnType<typeof statOf>>;

function readStat(dir: string): ProcStat | null {
  return statOf(procFile(dir, "stat") ?? "");
}

function sameLink(before: ProcStat, after: ProcStat | null): boolean {
  return (
    after !== null && before.start === after.start && before.ppid === after.ppid
  );
}

/** Capture possible adopters before the pass starts, including the driver. */
export function passAncestors(): number[] | undefined {
  if (process.platform !== "linux") return undefined;
  const pids: number[] = [];
  let pid = process.pid;
  while (pid > 0 && pids.length < MAX_ANCESTORS) {
    const stat = readStat(`/proc/${pid}`);
    if (stat === null || !Number.isSafeInteger(stat.ppid) || pids.includes(pid))
      return undefined;
    pids.push(pid);
    pid = stat.ppid;
  }
  return pid === 0 ? pids : undefined;
}

/**
 * A pass descendant can be reparented to a subreaper. For descendants of
 * this pass, a pre-existing adopter must have been on the driver's parent
 * chain. An older ancestor outside that chain proves different ancestry.
 * Re-read the links so a recycled PID or a reparent during the walk cannot
 * supply the proof.
 */
export function rootedOutsidePass(
  root: string,
  dir: string,
  candidate: ProcStat,
  passStart: number,
  adopters: readonly number[],
): boolean {
  const links = [{ dir, stat: candidate }];
  let child = candidate;
  while (child.ppid > 1 && links.length < MAX_ANCESTORS) {
    const parentDir = `${root}/${child.ppid}`;
    const parent = readStat(parentDir);
    const parentStart = comparableTicks(parent?.start ?? "");
    const childStart = comparableTicks(child.start);
    if (
      parent === null ||
      parent.state === "Z" ||
      parentStart === undefined ||
      childStart === undefined ||
      parentStart > childStart ||
      links.some((link) => link.dir === parentDir)
    )
      return false;
    links.push({ dir: parentDir, stat: parent });
    if (parentStart < passStart)
      return (
        !adopters.includes(child.ppid) &&
        links.reverse().every((link) => sameLink(link.stat, readStat(link.dir)))
      );
    child = parent;
  }
  return false;
}
