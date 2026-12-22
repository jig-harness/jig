// Scope: the boundary map (packages/boundaries.json) and the snapshots the
// package checks compare: the map, the workspace packages with their
// dependencies and evidence tasks, and the change-area catalog's package
// facts, read from any source (a git revision or a directory).
import { posix } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { load as loadYaml } from "../../plugin/shared/yaml.ts";

export const MAP_PATH = "packages/boundaries.json";
/** The root Turborepo configuration; kept under packages/ and named by `--root-turbo-json`. */
export const TURBO_JSON = "packages/turbo.json";
export const CATALOG_PATH = ".config/change-areas.yaml";

/** The tasks that leave evidence, in the order a package runs them. */
export const EVIDENCE_TASKS = [
  "generate",
  "typecheck",
  "build",
  "install-test",
  "replay",
] as const;
export type EvidenceTask = (typeof EVIDENCE_TASKS)[number];

/** One handler with a proof: it must keep a path, a package and a replay. */
export interface Obligation {
  id: string;
  handler: string;
  package: string;
  evidence: EvidenceTask;
  /** The ids of obligations this one takes over. */
  replaces?: string[];
}

/** An obligation given up on purpose, with the reason a reader can judge. */
export interface Retirement {
  id: string;
  reason: string;
}

export interface Line {
  tagPrefix: string | null;
  packages: string[];
}

/** A task given up on purpose: a package that no longer owes it, with the reason. */
export interface TaskRetirement {
  package: string;
  task: EvidenceTask;
  reason: string;
}

export interface BoundaryMap {
  lines: Record<string, Line>;
  obligations: Obligation[];
  retirements: Retirement[];
  /** Tasks a package gave up on purpose (a handler moved to another package). */
  taskRetirements: TaskRetirement[];
}

/** What a retirement's reason must say before it excuses anything. */
export const MIN_REASON_LENGTH = 10;

/** The one rule for a justified retirement: a reason a reader can judge. */
export const justified = (reason: string): boolean =>
  reason.trim().length >= MIN_REASON_LENGTH;

/** The ids of obligations retired with a justified reason. */
export const justifiedRetirements = (map: BoundaryMap): Set<string> =>
  new Set(map.retirements.filter((r) => justified(r.reason)).map((r) => r.id));

/** A package fact the checks need: where it is, what it needs, what it runs. */
export interface PackageInfo {
  name: string;
  dir: string;
  /** Workspace packages it depends on, by name. */
  deps: string[];
  /** Registry packages it declares (`dependencies` that are not `workspace:`). */
  npmDeps: string[];
  /** The evidence tasks its scripts define. */
  tasks: EvidenceTask[];
  /** Every script name it defines. */
  scripts: string[];
  /**
   * Repository folders outside `packages/` whose files its build bundles from
   * one shared source (`bundledSources` in its manifest). Its inputs, digest
   * and selection hold them.
   */
  bundledSources?: string[];
}

/** The change-area catalog's facts about one area. */
export interface AreaInfo {
  paths: string[];
  workspace: string[];
  impliedBy: string[];
}

/** Everything the selection reads at one revision. */
export interface Snapshot {
  map: BoundaryMap;
  packages: PackageInfo[];
  areas: Record<string, AreaInfo>;
  /** Every path that exists at this revision. */
  files: string[];
}

/** A source that cannot be read or does not hold what the checks need. */
export class SnapshotError extends Error {
  override name = "SnapshotError";
}

function strings(value: unknown, what: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
    throw new SnapshotError(`${what} must be a list of text`);
  return value as string[];
}

/** Paths that are normalised, relative and inside the repository, each once; every consumer reads this value and no other. */
function canonicalDirectories(paths: string[], what: string): string[] {
  for (const path of paths) {
    const canonical =
      path !== "" &&
      !path.includes("\\") &&
      !posix.isAbsolute(path) &&
      posix.normalize(path) === path &&
      path !== "." &&
      !path.startsWith("../") &&
      !path.endsWith("/");
    if (!canonical)
      throw new SnapshotError(
        `${what} lists "${path}", which is not a normalised repository-relative directory path`,
      );
  }
  return paths;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "")
    throw new SnapshotError(`${what} must be non-empty text`);
  return value;
}

/** Set an own enumerable property, so a name such as `__proto__` is stored, not treated as a prototype. */
function own<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function parseLines(value: unknown): Record<string, Line> {
  if (!isRecord(value))
    throw new SnapshotError(`${MAP_PATH}: "lines" must be an object`);
  const lines: Record<string, Line> = {};
  for (const [name, line] of Object.entries(value)) {
    if (!isRecord(line))
      throw new SnapshotError(`${MAP_PATH}: line ${name} must be an object`);
    const prefix = line.tagPrefix;
    if (prefix !== null && (typeof prefix !== "string" || prefix.trim() === ""))
      throw new SnapshotError(
        `${MAP_PATH}: line ${name} needs a non-empty tagPrefix or null`,
      );
    own(lines, name, {
      tagPrefix: prefix,
      packages: strings(line.packages, `${MAP_PATH}: line ${name} packages`),
    });
  }
  return lines;
}

function parseObligation(entry: unknown, i: number): Obligation {
  if (!isRecord(entry))
    throw new SnapshotError(`${MAP_PATH}: obligation ${i} must be an object`);
  const evidence = text(entry.evidence, `obligation ${i} evidence`);
  if (!(EVIDENCE_TASKS as readonly string[]).includes(evidence))
    throw new SnapshotError(
      `${MAP_PATH}: obligation ${i} evidence must be one of ${EVIDENCE_TASKS.join(", ")}`,
    );
  const replaces =
    entry.replaces === undefined
      ? {}
      : { replaces: strings(entry.replaces, `obligation ${i} replaces`) };
  return {
    id: text(entry.id, `obligation ${i} id`),
    handler: text(entry.handler, `obligation ${i} handler`),
    package: text(entry.package, `obligation ${i} package`),
    evidence: evidence as EvidenceTask,
    ...replaces,
  };
}

function parseRetirement(entry: unknown, i: number): Retirement {
  if (!isRecord(entry))
    throw new SnapshotError(`${MAP_PATH}: retirement ${i} must be an object`);
  return {
    id: text(entry.id, `retirement ${i} id`),
    reason: text(entry.reason, `retirement ${i} reason`),
  };
}

function parseTaskRetirement(entry: unknown, i: number): TaskRetirement {
  if (!isRecord(entry))
    throw new SnapshotError(
      `${MAP_PATH}: task retirement ${i} must be an object`,
    );
  const task = text(entry.task, `task retirement ${i} task`);
  if (!(EVIDENCE_TASKS as readonly string[]).includes(task))
    throw new SnapshotError(
      `${MAP_PATH}: task retirement ${i} task must be one of ${EVIDENCE_TASKS.join(", ")}`,
    );
  return {
    package: text(entry.package, `task retirement ${i} package`),
    task: task as EvidenceTask,
    reason: text(entry.reason, `task retirement ${i} reason`),
  };
}

/** Parse and validate the boundary map; throws `SnapshotError` when invalid. */
export function parseBoundaryMap(source: string): BoundaryMap {
  let doc: unknown;
  try {
    doc = JSON.parse(source);
  } catch (error) {
    throw new SnapshotError(
      `${MAP_PATH} is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(doc) || doc.schema !== 1)
    throw new SnapshotError(`${MAP_PATH} must be an object with "schema": 1`);
  const list = (value: unknown, what: string, optional = false): unknown[] => {
    if (value === undefined && optional) return [];
    if (!Array.isArray(value))
      throw new SnapshotError(`${MAP_PATH}: "${what}" must be a list`);
    return value;
  };
  return {
    lines: parseLines(doc.lines),
    obligations: list(doc.obligations, "obligations").map(parseObligation),
    retirements: list(doc.retirements, "retirements").map(parseRetirement),
    taskRetirements: list(doc.taskRetirements, "taskRetirements", true).map(
      parseTaskRetirement,
    ),
  };
}

/** What a `packages/<dir>/package.json` tells the checks. */
export function parsePackage(source: string, dir: string): PackageInfo {
  let doc: unknown;
  try {
    doc = JSON.parse(source);
  } catch (error) {
    throw new SnapshotError(
      `${dir}/package.json is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(doc))
    throw new SnapshotError(`${dir}/package.json must be an object`);
  const scripts = isRecord(doc.scripts) ? Object.keys(doc.scripts) : [];
  const declared = Object.entries(
    isRecord(doc.dependencies) ? doc.dependencies : {},
  ).filter(([, spec]) => typeof spec === "string");
  const isWorkspace = ([, spec]: [string, unknown]) =>
    typeof spec === "string" && spec.startsWith("workspace:");
  const deps = declared.filter(isWorkspace).map(([name]) => name);
  const npmDeps = declared.filter((d) => !isWorkspace(d)).map(([name]) => name);
  return {
    name: text(doc.name, `${dir}/package.json name`),
    dir,
    deps,
    npmDeps,
    scripts,
    bundledSources: canonicalDirectories(
      strings(
        doc.bundledSources === undefined ? [] : doc.bundledSources,
        `${dir}/package.json bundledSources`,
      ),
      `${dir}/package.json bundledSources`,
    ),
    tasks: EVIDENCE_TASKS.filter((task) => scripts.includes(task)),
  };
}

/** The areas of a change-area catalog, reduced to what selection reads. */
export function parseAreas(source: string): Record<string, AreaInfo> {
  const doc = loadYaml(source);
  if (!isRecord(doc) || !isRecord(doc.areas))
    throw new SnapshotError(`${CATALOG_PATH} has no areas`);
  const areas: Record<string, AreaInfo> = {};
  for (const [name, area] of Object.entries(doc.areas)) {
    if (!isRecord(area))
      throw new SnapshotError(
        `${CATALOG_PATH}: area ${name} must be an object`,
      );
    own(areas, name, {
      paths: strings(area.paths, `${CATALOG_PATH}: ${name} paths`),
      workspace: strings(
        area.workspace ?? [],
        `${CATALOG_PATH}: ${name} workspace`,
      ),
      impliedBy: strings(
        area.impliedBy ?? [],
        `${CATALOG_PATH}: ${name} impliedBy`,
      ),
    });
  }
  return areas;
}

/** What a revision offers: one file's text (undefined when absent) and every path. */
export interface Source {
  read(path: string): string | undefined;
  files(): string[];
}

/** The package directories of a source: `packages/<name>` holding a package.json. */
export function packageDirs(files: string[]): string[] {
  return files
    .map((f) => /^(packages\/[^/]+)\/package\.json$/.exec(f)?.[1])
    .filter((dir): dir is string => dir !== undefined)
    .sort();
}

/** Read one revision. Throws `SnapshotError` when a needed file is unreadable. */
export function readSnapshot(source: Source): Snapshot {
  const files = source.files();
  const mapText = source.read(MAP_PATH);
  if (mapText === undefined)
    throw new SnapshotError(`${MAP_PATH} does not exist`);
  const catalog = source.read(CATALOG_PATH);
  if (catalog === undefined)
    throw new SnapshotError(`${CATALOG_PATH} does not exist`);
  const packages = packageDirs(files).map((dir) => {
    const body = source.read(`${dir}/package.json`);
    if (body === undefined)
      throw new SnapshotError(`${dir}/package.json is unreadable`);
    return parsePackage(body, dir);
  });
  return {
    map: parseBoundaryMap(mapText),
    packages,
    areas: parseAreas(catalog),
    files,
  };
}
