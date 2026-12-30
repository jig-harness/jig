/** Linux process identities used to narrow a pass's unreadable candidates. */
import { readFileSync } from "node:fs";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";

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

/** The real user a process runs as, which its entry's owner need not tell. */
export function realUidOf(dir: string): number | undefined {
  const uid = /^Uid:\s+(\d+)/m.exec(procFile(dir, "status") ?? "")?.[1];
  return uid === undefined ? undefined : comparableTicks(uid);
}

type Link = { dir: string; stat: ProcStat };
type Placed = { uid: number | undefined; cgroup: string | undefined };
export interface PassEvidence {
  start: number;
  ancestors: readonly number[];
  entry: string;
  pgid: number | undefined;
  cgroup: string | undefined;
}

/** One `NAME=value` entry of a process environment. */
const ENVIRONMENT_ENTRY = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * What a link's own environment says: it carries the pass token, it
 * provably does not, or it cannot tell. Only a well-formed environment
 * counts as proof: an exiting process reads as empty, and a process that
 * renames itself (Chromium and Electron do) can zero its environment area
 * or overwrite it with arguments.
 */
function linkEnvironment(dir: string, entry: string): "pass" | "free" | null {
  const entries = (procFile(dir, "environ") ?? "")
    .split("\0")
    .filter((part) => part !== "");
  if (entries.includes(entry)) return "pass";
  return entries.length > 0 &&
    entries.every((part) => ENVIRONMENT_ENTRY.test(part))
    ? "free"
    : null;
}

/**
 * A token-free environment alone does not exclude a pass descendant that
 * stripped the token (`env -u`): that one stays in the pass's process group
 * and cgroup. The proof therefore needs both of the pass's identities known
 * and the parent in neither. A descendant that also leaves the pass's
 * session and cgroup after stripping the token is not excluded; it is as
 * invisible to the scan's token test when readable, so that case needs a
 * different identification of the pass (a cgroup of its own), not another
 * condition here.
 */
function outsideGroupAndCgroup(dir: string, pass: PassEvidence): boolean {
  if (pass.pgid === undefined || pass.cgroup === undefined) return false;
  const cgroup = cgroupOf(dir);
  return cgroup !== undefined && cgroup !== pass.cgroup;
}

/** The chain still holds the same processes, linked the same way. */
function stable(links: readonly Link[]): boolean {
  return links
    .slice()
    .reverse()
    .every((link) => sameLink(link.stat, readStat(link.dir)));
}

/** Whether `child` is `daemon`'s own process: the same user, not `own`, in the same cgroup. */
function runByDaemon(child: Placed, daemon: Placed, own: number): boolean {
  return (
    daemon.uid !== undefined &&
    daemon.uid !== own &&
    child.uid === daemon.uid &&
    child.cgroup === daemon.cgroup
  );
}

/**
 * Whether the last of `links`, a driver's ancestor older than the pass, is
 * another user's daemon that runs the candidate's branch itself, as a remote
 * access service runs one login beside another. No cgroup there may be the
 * pass's or in this user's service manager; all is read again at the end.
 */
function branchOfSharedDaemon(
  links: readonly Link[],
  { cgroup: passCgroup }: PassEvidence,
): boolean {
  const own = process.getuid?.();
  if (own === undefined || passCgroup === undefined) return false;
  const read = (): Placed[] =>
    links.map(({ dir }) => ({ uid: realUidOf(dir), cgroup: cgroupOf(dir) }));
  const before = read();
  const [daemon, child] = before.toReversed();
  if (!daemon || !child) return false;
  const outside = ({ uid, cgroup }: Placed): boolean =>
    uid !== undefined &&
    cgroup !== undefined &&
    cgroup !== passCgroup &&
    !cgroup.split("/").includes(`user@${own}.service`);
  return (
    runByDaemon(child, daemon, own) &&
    before.every(outside) &&
    stable(links) &&
    JSON.stringify(read()) === JSON.stringify(before)
  );
}

/** What `links` prove that end at `pid`, a process older than the pass. */
const belowOlder = (links: readonly Link[], pass: PassEvidence, pid: number) =>
  pass.ancestors.includes(pid)
    ? branchOfSharedDaemon(links, pass)
    : stable(links);

/**
 * Whether the candidate's ancestry proves it is not a pass process. Linux
 * reparents an orphan only to a living ancestor it was born under, so every
 * current ancestor of a pass descendant is a pass process, the driver or
 * one of the driver's recorded ancestors. A link that is none of these
 * proves the candidate outside the pass: a live ancestor older than the
 * pass, or a readable one outside the pass's process group whose
 * environment lacks the pass token. The latter is the test the scan already
 * applies to every readable process, and what it starts inherits that
 * environment. A recorded ancestor of the driver could have adopted a pass
 * descendant, so reaching one first proves nothing, unless it is a shared
 * daemon and the branch its own (`branchOfSharedDaemon`). A different cgroup or a
 * PID namespace below this scan's is not that proof either: a helper the
 * pass starts can move itself or its child between cgroups and create a PID
 * namespace for its own children, so neither identifies the pass, and a
 * container's same-user process stays unknown without ancestry evidence.
 * The links are re-read
 * at the end so a recycled PID or a reparent during the walk cannot supply
 * the proof.
 */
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
      links.some((link) => link.dir === parentDir) ||
      parent.pgrp === pass.pgid ||
      (parentStart >= pass.start && pass.ancestors.includes(child.ppid))
    )
      return false;
    links.push({ dir: parentDir, stat: parent });
    if (parentStart < pass.start) return belowOlder(links, pass, child.ppid);
    const environment = linkEnvironment(parentDir, pass.entry);
    if (environment === "pass") return false;
    if (environment === "free")
      return outsideGroupAndCgroup(parentDir, pass) && stable(links);
    child = parent;
  }
  return false;
}
