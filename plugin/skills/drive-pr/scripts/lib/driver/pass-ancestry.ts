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
 * Whether a live ancestor of `candidate` still shows the pass: an environment
 * that carries the token, or membership in the pass's process group. A helper
 * the pass starts can move itself or its child into another cgroup — and out
 * of the pass's process group — before that child loses its own environment,
 * so a different cgroup on the candidate is not proof until this walk finds
 * no such ancestor. An unreadable environment hides the token, and a chain
 * that changes under the read can hide it too; neither is positive evidence,
 * so only what the walk actually read counts as "no", and a walk that stops
 * at its bound read nothing about the links past it.
 */
function ancestryShowsPass(
  root: string,
  candidate: ProcStat,
  pass: PassEvidence,
): boolean {
  const links: Link[] = [];
  let child = candidate;
  while (child.ppid > 1 && links.length < MAX_ANCESTORS) {
    const dir = `${root}/${child.ppid}`;
    const stat = readStat(dir);
    // An ancestor that cannot be read to its end may still be the pass.
    if (stat === null || stat.state === "Z") return true;
    links.push({ dir, stat });
    if (pass.pgid !== undefined && stat.pgrp === pass.pgid) return true;
    if (linkEnvironment(dir, pass.entry) === "pass") return true;
    child = stat;
  }
  // An unfinished walk is not evidence either: the link that would show the
  // pass can be the one past the bound.
  if (child.ppid > 1) return true;
  // A chain that changed under the read may have dropped the pass from it.
  return !links.every((link) => sameLink(link.stat, readStat(link.dir)));
}

/**
 * Whether `dir` sits in a known cgroup other than the pass's. A process
 * inherits its cgroup at fork, so a pass descendant starts in the pass's
 * cgroup; another actor — a container runtime placing an image process — is
 * what puts it elsewhere, and adoption never moves it. A helper the pass
 * starts can still move itself or its child between cgroups, so this alone
 * never rules out a descendant: the process must also have been created
 * inside a nested PID namespace, which no move can produce, and its ancestry
 * must show no pass. A cgroup that cannot be read proves nothing.
 */
function outsideCgroup(dir: string, pass: PassEvidence): boolean {
  if (pass.cgroup === undefined) return false;
  const cgroup = cgroupOf(dir);
  return cgroup !== undefined && cgroup !== pass.cgroup;
}

/**
 * Whether `dir` was created inside a PID namespace below the one this scan
 * reads `/proc` from — the shape a container runtime gives an image's
 * processes. A running process cannot join another PID namespace: `setns`
 * affects only the children it creates afterwards, and those are new
 * processes. So neither a move into another cgroup nor a new process group
 * can produce this, and `status` stays readable when `environ` does not.
 */
function nestedNamespace(dir: string): boolean {
  const names = /^NSpid:\s+(.+)$/m.exec(procFile(dir, "status") ?? "")?.[1];
  return names !== undefined && names.trim().split(/\s+/).length > 1;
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
  return pass.pgid !== undefined && outsideCgroup(dir, pass);
}

/**
 * What a younger ancestor says about the candidate. Only a well-formed
 * token-free environment outside the pass's group and cgroup is a proof:
 * the pass starts everything with the token, so an ancestor that provably
 * lacks it is not a pass process. An environment that cannot prove the
 * token's absence is never proof, whatever real UID its process reports: a
 * command the pass ran with elevated privileges looks the same, so the walk
 * must go on above it.
 */
type BranchEvidence =
  | { kind: "inside" }
  | { kind: "free-outside" }
  | { kind: "unknown" };

/** Evidence from a younger ancestor after its process group was checked. */
function branchEvidence(dir: string, pass: PassEvidence): BranchEvidence {
  const environment = linkEnvironment(dir, pass.entry);
  if (environment === "pass") return { kind: "inside" };
  if (environment === "free")
    return outsideGroupAndCgroup(dir, pass)
      ? { kind: "free-outside" }
      : { kind: "inside" };
  return { kind: "unknown" };
}

/**
 * The chain still holds the same processes, linked the same way. A reparent,
 * a recycled PID or an exited link would otherwise let a stale walk supply
 * the proof.
 */
function stable(links: readonly Link[]): boolean {
  return links
    .slice()
    .reverse()
    .every((link) => sameLink(link.stat, readStat(link.dir)));
}

/**
 * The next ancestor the walk may consider, or `null` when the chain cannot
 * supply the proof: an unreadable, dying or younger parent, a cycle, an
 * ancestor in the pass's process group, or one of the driver's own
 * recorded ancestors (which a pass descendant could have been adopted by).
 */
function nextAncestor(
  root: string,
  child: ProcStat,
  links: readonly Link[],
  pass: PassEvidence,
): { dir: string; parent: ProcStat; start: number } | null {
  const dir = `${root}/${child.ppid}`;
  const parent = readStat(dir);
  const start = comparableTicks(parent?.start ?? "");
  const childStart = comparableTicks(child.start);
  if (
    parent === null ||
    parent.state === "Z" ||
    start === undefined ||
    childStart === undefined ||
    start > childStart ||
    links.some((link) => link.dir === dir) ||
    (pass.pgid !== undefined && parent.pgrp === pass.pgid) ||
    pass.ancestors.includes(child.ppid)
  )
    return null;
  return { dir, parent, start };
}

/**
 * Whether the candidate's ancestry proves it is not a pass process. Linux
 * reparents an orphan only to a living ancestor it was born under, so every
 * current ancestor of a pass descendant is a pass process, the driver or one
 * of the driver's recorded ancestors. Only evidence adoption cannot produce
 * may clear the candidate: it was created inside a PID namespace below this
 * scan's, its own cgroup is readable and is not the pass's, and no live
 * ancestor still shows the pass (a helper the pass starts can move itself or
 * its child into another cgroup, so the cgroup alone is not proof, while a
 * move can never put a process into another PID namespace); a live ancestor
 * older than the pass (the driver's own chain, which is where a pass
 * descendant would be adopted, is recorded and stops the walk first); or an
 * ancestor outside the pass's group and cgroup with a well-formed
 * environment that lacks the token.
 *
 * A different real UID is not that evidence: a command the pass ran with
 * elevated privileges has one too, so the walk goes on above it rather than
 * clearing the candidate. Nor is a chain that ends at the init process, even
 * with a foreign UID above it: when a pass or intermediate process exits,
 * Linux reparents its surviving descendants to init, so init is exactly one
 * of the adopters a chain can reach, and a walk that stopped early says
 * nothing at all. The links are re-read at the end so a recycled PID, a
 * reparent or an exited link during the walk cannot supply the proof.
 */
export function rootedOutsidePass(
  root: string,
  dir: string,
  candidate: ProcStat,
  pass: PassEvidence,
): boolean {
  if (
    outsideCgroup(dir, pass) &&
    nestedNamespace(dir) &&
    !ancestryShowsPass(root, candidate, pass)
  )
    return true;
  const links: Link[] = [{ dir, stat: candidate }];
  let child = candidate;
  while (child.ppid > 1 && links.length < MAX_ANCESTORS) {
    const step = nextAncestor(root, child, links, pass);
    if (step === null) return false;
    links.push({ dir: step.dir, stat: step.parent });
    if (step.start < pass.start) return stable(links);
    const evidence = branchEvidence(step.dir, pass);
    if (evidence.kind === "inside") return false;
    if (evidence.kind === "free-outside") return stable(links);
    child = step.parent;
  }
  return false;
}
