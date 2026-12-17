// Scope: which evidence a change owes. From the base and candidate snapshots
// and the changed files (old and new paths), it takes the union of what each
// revision says is affected: packages that own a changed path, the packages
// the change-area catalog's `workspace` lists and `impliedBy` edges reach,
// and every dependent of those at either revision. When the scope cannot be
// known it selects everything and says why. Pure: no file or process access.
import { matchesGlob } from "../../plugin/shared/glob.ts";
import { justified, type Snapshot } from "./boundaries.ts";
import type { Change } from "./git-source.ts";

/** One piece of required evidence: a task of a package. */
export interface EvidenceKey {
  package: string;
  task: string;
}

export const keyId = (key: EvidenceKey): string => `${key.package}#${key.task}`;

/** The result of a selection. */
export interface Selection {
  /** True when the scope was uncertain and everything was selected. */
  all: boolean;
  /** Why the scope was uncertain; empty when it was not. */
  reasons: string[];
  /** The selected packages, by name. */
  packages: string[];
  /** The evidence the selected packages owe. */
  required: EvidenceKey[];
}

/** What a selection reads. An absent snapshot or change list is uncertain scope. */
export interface SelectionInput {
  base: Snapshot | undefined;
  candidate: Snapshot | undefined;
  changes: Change[] | undefined;
  /** Why a snapshot or the change list is absent, for the report. */
  unavailable?: string[];
}

/** Root files whose change can alter every build. */
export const ROOT_TOOLCHAIN = [
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "mise.toml",
  "packages/turbo.json",
  "tsconfig.json",
  ".gitignore",
];

/** The tool itself: a change to it can change what every check means. */
export const TOOL_DIR = "tools/packages/";

/** Every path a change touches: where the file is, and where it was. */
export function touchedPaths(changes: Change[]): string[] {
  return changes.flatMap((c) => (c.oldPath ? [c.path, c.oldPath] : [c.path]));
}

function owner(dirs: Map<string, string>, path: string): string | undefined {
  for (const [dir, name] of dirs)
    if (path === dir || path.startsWith(`${dir}/`)) return name;
  return undefined;
}

/** What a release line demands of every package on it, whatever its scripts say. */
const LINE_MINIMUM = ["typecheck", "build", "install-test"];
const INTERNAL_MINIMUM = ["typecheck"];

/** The tasks the package's release line demands: all three for a tagged line, typecheck for the internal one. */
function minimumTasks(
  pkg: Snapshot["packages"][number],
  candidate: Snapshot,
): string[] {
  const line = Object.values(candidate.map.lines).find((l) =>
    l.packages.includes(pkg.name),
  );
  return line?.tagPrefix ? LINE_MINIMUM : INTERNAL_MINIMUM;
}

/**
 * The tasks a package owes: the minimum its release line demands (a tagged
 * line: typecheck, build and install-test; the internal one: typecheck),
 * with those its scripts define at either revision, so a script deleted from
 * a package that remains is still owed (and reported as missing evidence)
 * rather than dropped silently. The base package is found by name or by
 * directory, so renaming a package in place keeps what it owed. Only a
 * justified `taskRetirements` entry lifts a task: for one the package no
 * longer defines (a handler that moved to another package), or one that is
 * only the line's minimum.
 */
function owed(
  pkg: Snapshot["packages"][number],
  base: Snapshot | undefined,
  candidate: Snapshot,
): EvidenceKey[] {
  const before = (base?.packages ?? [])
    .filter((p) => p.name === pkg.name || p.dir === pkg.dir)
    .flatMap((p) => p.tasks);
  const retired = candidate.map.taskRetirements.filter(
    (r) =>
      justified(r.reason) &&
      (r.package === pkg.name ||
        (base?.packages ?? []).some(
          (p) => p.dir === pkg.dir && p.name === r.package,
        )),
  );
  const lifted = (task: string, defined: boolean) =>
    retired.some((r) => r.task === task) && !defined;
  const tasks = [
    ...[...before, ...pkg.tasks].filter(
      (t) => !lifted(t, pkg.tasks.includes(t as never)),
    ),
    ...minimumTasks(pkg, candidate).filter(
      (t) => !retired.some((r) => r.task === t),
    ),
  ];
  return [...new Set(tasks)].map((task) => ({ package: pkg.name, task }));
}

function everything(
  candidate: Snapshot,
  base: Snapshot | undefined,
  reasons: string[],
): Selection {
  return {
    all: true,
    reasons,
    packages: candidate.packages.map((p) => p.name),
    required: candidate.packages.flatMap((p) => owed(p, base, candidate)),
  };
}

/** The package-owning directories of both revisions, by directory. */
function dirsOf(...snapshots: Snapshot[]): Map<string, string> {
  const dirs = new Map<string, string>();
  for (const snap of snapshots)
    for (const p of snap.packages) dirs.set(p.dir, p.name);
  return dirs;
}

/** Why a snapshot or the change list is absent, or empty of packages. */
function absenceReasons(input: SelectionInput): string[] {
  const { base, candidate, changes } = input;
  const reasons = [...(input.unavailable ?? [])];
  if (!reasons.length) {
    if (!base) reasons.push("the base revision could not be read");
    if (!candidate) reasons.push("the candidate could not be read");
    if (!changes) reasons.push("the changed files could not be listed");
  }
  if (base && base.packages.length === 0)
    reasons.push("the base revision predates packages/");
  return reasons;
}

/** Why one touched path makes the scope uncertain, if it does. */
function pathReason(
  path: string,
  dirs: Map<string, string>,
): string | undefined {
  if (ROOT_TOOLCHAIN.includes(path))
    return `root toolchain file ${path} changed`;
  if (path.startsWith(TOOL_DIR))
    return `the package check itself changed (${path})`;
  if (path.startsWith("packages/") && !owner(dirs, path))
    return `${path} is under packages/ but no package owns it`;
  return undefined;
}

/** The reasons the scope is uncertain; empty when it can be known. */
export function uncertainty(input: SelectionInput): string[] {
  const reasons = absenceReasons(input);
  const { base, candidate, changes } = input;
  if (!base || !candidate || !changes) return reasons;
  const dirs = dirsOf(base, candidate);
  for (const path of touchedPaths(changes)) {
    const reason = pathReason(path, dirs);
    if (reason) reasons.push(reason);
  }
  return [...new Set(reasons)];
}

/** The packages whose directories hold a touched path, at either revision. */
function ownersOf(touched: string[], dirs: Map<string, string>): Set<string> {
  const owners = new Set<string>();
  for (const path of touched) {
    const name = owner(dirs, path);
    if (name) owners.add(name);
  }
  return owners;
}

/**
 * The packages the catalog reaches at one revision: the areas a touched path
 * seeds, the areas their `impliedBy` edges add, and each area's workspace
 * directories.
 */
function catalogPackages(
  snap: Snapshot,
  touched: string[],
  dirs: Map<string, string>,
): string[] {
  const seeded = new Set(
    Object.entries(snap.areas)
      .filter(([, area]) =>
        touched.some((path) =>
          area.paths.some((glob) => matchesGlob(path, glob)),
        ),
      )
      .map(([name]) => name),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, area] of Object.entries(snap.areas))
      if (!seeded.has(name) && area.impliedBy.some((a) => seeded.has(a))) {
        seeded.add(name);
        grew = true;
      }
  }
  return [...seeded]
    .flatMap((name) => snap.areas[name]?.workspace ?? [])
    .flatMap((ws) => dirs.get(ws) ?? []);
}

/** Add every package that depends, directly or not, on one already selected. */
function addDependents(selected: Set<string>, snapshots: Snapshot[]): void {
  const edges = snapshots.flatMap((s) =>
    s.packages.flatMap((p) => p.deps.map((dep) => ({ from: p.name, dep }))),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (const { from, dep } of edges)
      if (selected.has(dep) && !selected.has(from)) {
        selected.add(from);
        grew = true;
      }
  }
}

/** The evidence the change owes: everything, or what the union of both revisions reaches. */
export function selectEvidence(input: SelectionInput): Selection {
  const { base, candidate, changes } = input;
  const reasons = uncertainty(input);
  if (!candidate) return { all: true, reasons, packages: [], required: [] };
  if (reasons.length || !base || !changes)
    return everything(candidate, base, reasons);

  const dirs = dirsOf(base, candidate);
  const touched = touchedPaths(changes);
  const selected = ownersOf(touched, dirs);
  for (const snap of [base, candidate])
    for (const name of catalogPackages(snap, touched, dirs)) selected.add(name);
  addDependents(selected, [base, candidate]);

  const present = candidate.packages.filter((p) => selected.has(p.name));
  return {
    all: false,
    reasons: [],
    packages: present.map((p) => p.name),
    required: present.flatMap((p) => owed(p, base, candidate)),
  };
}
