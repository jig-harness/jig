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
    after !== null &&
    before.start === after.start &&
    before.ppid === after.ppid &&
    before.pgrp === after.pgrp &&
    after.state !== "Z"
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

function validCgroup(path: string): boolean {
  return (
    path.startsWith("/") &&
    !path.includes("\n") &&
    !path.includes("//") &&
    !path.split("/").some((part) => part === "." || part === "..") &&
    (path.length === 1 || !path.endsWith("/"))
  );
}

/** Parse only a canonical unified cgroup v2 membership. */
export function cgroupOf(dir: string): string | undefined {
  const text = procFile(dir, "cgroup");
  const match = text === null ? null : /^0::(\/[^\n]*)\n?$/.exec(text);
  const path = match?.[1];
  if (path === undefined || !validCgroup(path)) return undefined;
  return path;
}

type Link = { dir: string; stat: ProcStat };
export interface PassEvidence {
  start: number;
  ancestors: readonly number[];
  entry: string;
  pgid: number | undefined;
  cgroup: string | undefined;
}

/** An independent service branch must have a stable disjoint v2 cgroup. */
function independentBranch(
  root: string,
  young: Link[],
  pass: PassEvidence,
): boolean {
  const { pgid, cgroup, entry } = pass;
  if (
    pgid === undefined ||
    cgroup === undefined ||
    !validCgroup(cgroup) ||
    cgroup === "/"
  )
    return false;
  if (
    young.some(
      (link) => link.stat.pgrp === pgid || link.dir === `${root}/${pgid}`,
    )
  )
    return false;
  const serviceRoot = young[young.length - 1];
  if (serviceRoot === undefined) return false;
  const service = cgroupOf(serviceRoot.dir);
  if (
    service === undefined ||
    service === "/" ||
    service === cgroup ||
    service.startsWith(`${cgroup}/`) ||
    cgroup.startsWith(`${service}/`)
  )
    return false;
  for (const [index, link] of young.entries()) {
    if (cgroupOf(link.dir) !== service) return false;
    const env = procFile(link.dir, "environ");
    if (index === young.length - 1 && (env === null || env === ""))
      return false;
    if (env?.split("\0").includes(entry)) return false;
  }
  return young.every((link) => cgroupOf(link.dir) === service);
}

/** Re-read ancestry and require independent evidence for a new service branch. */
export function rootedOutsidePass(
  root: string,
  dir: string,
  candidate: ProcStat,
  pass: PassEvidence,
): boolean {
  const links: Link[] = [{ dir, stat: candidate }];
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
    if (parentStart < pass.start) {
      if (
        pass.ancestors.includes(child.ppid) &&
        !independentBranch(root, links.slice(0, -1), pass)
      )
        return false;
      return links
        .slice()
        .reverse()
        .every((link) => sameLink(link.stat, readStat(link.dir)));
    }
    child = parent;
  }
  return false;
}
