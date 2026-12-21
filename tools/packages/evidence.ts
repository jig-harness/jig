// Scope: the evidence the package tasks leave and the digests that tie it to
// the inputs it was made from. Each evidence task writes
// `packages/<dir>/.evidence/<task>.record`; the reconciliation reads them back
// and compares each input digest with the digest of the inputs now. Evidence
// is a declared output of the cached tasks, so a cache hit restores it with
// the digest of the inputs that produced it.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { walk } from "../../lib/files.ts";
import { type PackageInfo, parsePackage, TURBO_JSON } from "./boundaries.ts";
import { declaredNpm, EVIDENCE_DIR, inputFiles } from "./inputs.ts";

/** A workspace the package checks cannot read: no root, a missing or cyclic package. */
export class EvidenceError extends Error {
  override name = "EvidenceError";
}

/** One task's result for one package. */
export interface Evidence {
  package: string;
  task: string;
  /** The digest of the package's inputs when the task ran. */
  inputDigest: string;
  status: "passed" | "failed";
  /** What the task checked; zero is not a pass. */
  cases: number;
  /** What it left out; anything above zero is not a pass. */
  skipped: number;
  /** The digest of what a build produced. */
  outputDigest?: string;
  /** The obligations a replay ran. */
  covered?: string[];
  /** The repository files the test file of each replay suite imports, directly or not. */
  reached?: Record<string, string[]>;
}

const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

/** The repository root: the nearest directory above `from` holding the Turborepo configuration. */
export function findRoot(from: string): string {
  for (let dir = from; ; ) {
    if (existsSync(join(dir, TURBO_JSON))) return dir;
    const parent = join(dir, "..");
    if (parent === dir)
      throw new EvidenceError(`no Turborepo configuration above ${from}`);
    dir = parent;
  }
}

/** The workspace packages on disk, by directory under `packages/`. */
export function listPackages(root: string): PackageInfo[] {
  const base = join(root, "packages");
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter(
      (e) => e.isDirectory() && existsSync(join(base, e.name, "package.json")),
    )
    .map((e) =>
      parsePackage(
        readFileSync(join(base, e.name, "package.json"), "utf8"),
        `packages/${e.name}`,
      ),
    )
    .sort((a, b) => a.dir.localeCompare(b.dir));
}

/** The registry packages a package may bundle, read against the repository's `bun.lock`. */
export function npmAllowed(
  root: string,
  packages: PackageInfo[],
  name: string,
): Set<string> {
  const lock = join(root, "bun.lock");
  return declaredNpm(
    packages,
    name,
    existsSync(lock) ? readFileSync(lock, "utf8") : "",
  );
}

/** The digest of a directory's files: names and contents, in order. */
export function digestFiles(dir: string, files: string[]): string {
  const hash = createHash("sha256");
  for (const file of files)
    hash.update(
      `${file.replaceAll("\\", "/")}\0${sha256(readFileSync(join(dir, file)))}\n`,
    );
  return hash.digest("hex");
}

/** The digest of what a build wrote: every file under `dir`. */
export function artifactDigest(dir: string): string {
  return digestFiles(dir, walk(dir, []).sort());
}

/** The files every package depends on, as the Turborepo configuration names them. */
function globalInputs(root: string): string[] {
  const turbo: unknown = JSON.parse(
    readFileSync(join(root, TURBO_JSON), "utf8"),
  );
  const names =
    isRecord(turbo) && Array.isArray(turbo.globalDependencies)
      ? (turbo.globalDependencies as string[])
      : [];
  return names.filter((f) => existsSync(join(root, f))).sort();
}

/** Preserve the UTF-16 order used by existing evidence digests. */
function compareInputNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function packageHasher(root: string, packages: PackageInfo[]) {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const pkgCache = new Map<string, string>();
  const dirCache = new Map<string, string>();
  const dirDigest = (dir: string): string => {
    const cached = dirCache.get(dir);
    if (cached !== undefined) return cached;
    const digest = digestFiles(join(root, dir), inputFiles(join(root, dir)));
    dirCache.set(dir, digest);
    return digest;
  };
  const globalDigest = digestFiles(root, globalInputs(root));
  const seen = new Set<string>();
  const one = (pkgName: string): string => {
    const cached = pkgCache.get(pkgName);
    if (cached !== undefined) return cached;
    const pkg = byName.get(pkgName);
    if (!pkg) throw new EvidenceError(`no package ${pkgName}`);
    if (seen.has(pkgName))
      throw new EvidenceError(`dependency cycle at ${pkgName}`);
    seen.add(pkgName);
    const parts = [
      dirDigest(pkg.dir),
      ...[...(pkg.bundledSources ?? [])].sort(compareInputNames).map(dirDigest),
      ...[...pkg.deps].sort(compareInputNames).map(one),
    ];
    seen.delete(pkgName);
    const digest = sha256(parts.join("\n"));
    pkgCache.set(pkgName, digest);
    return digest;
  };
  return (name: string): string => sha256([one(name), globalDigest].join("\n"));
}

/**
 * The digest of a package's inputs: its own files, the digests of the
 * workspace packages it depends on, and the global inputs (lockfile, tool
 * versions, shared configuration, the build script). Output directories are
 * not inputs.
 */
export function inputDigest(
  root: string,
  name: string,
  packages: PackageInfo[] = listPackages(root),
): string {
  return packageHasher(root, packages)(name);
}

/** The current input digest and optional dist output digest of each workspace package. */
export function packageDigests(
  root: string,
  packages: PackageInfo[],
): {
  digests: Record<string, string>;
  outputDigests: Record<string, string | undefined>;
} {
  const digestOf = packageHasher(root, packages);
  return {
    digests: Object.fromEntries(
      packages.map((p) => [p.name, digestOf(p.name)]),
    ),
    outputDigests: Object.fromEntries(
      packages.map((p) => {
        const dist = join(root, p.dir, "dist");
        return [p.name, existsSync(dist) ? artifactDigest(dist) : undefined];
      }),
    ),
  };
}

/** Write one evidence record into its package's evidence directory. */
export function writeEvidence(
  root: string,
  dir: string,
  evidence: Evidence,
): void {
  const out = join(root, dir, EVIDENCE_DIR);
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, `${evidence.task}.record`),
    `${JSON.stringify(evidence, null, 2)}\n`,
  );
}

/** Remove every package's evidence, so a run can only be judged by its own. */
export function clearEvidence(root: string): void {
  for (const pkg of listPackages(root))
    rmSync(join(root, pkg.dir, EVIDENCE_DIR), { recursive: true, force: true });
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

const isStringLists = (value: unknown): value is Record<string, string[]> =>
  isRecord(value) && Object.values(value).every(isStringList);

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

function isEvidence(doc: unknown): doc is Evidence {
  return (
    isRecord(doc) &&
    typeof doc.package === "string" &&
    doc.package !== "" &&
    typeof doc.task === "string" &&
    doc.task !== "" &&
    typeof doc.inputDigest === "string" &&
    (doc.status === "passed" || doc.status === "failed") &&
    isCount(doc.cases) &&
    isCount(doc.skipped) &&
    (doc.outputDigest === undefined || typeof doc.outputDigest === "string") &&
    (doc.covered === undefined || isStringList(doc.covered)) &&
    (doc.reached === undefined || isStringLists(doc.reached))
  );
}

/** One evidence file's record, or why it is not evidence. */
function readRecord(file: string): { record?: Evidence; why?: string } {
  try {
    const doc: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isEvidence(doc)
      ? { record: doc }
      : { why: "not an evidence record" };
  } catch (error) {
    return { why: error instanceof Error ? error.message : String(error) };
  }
}

function evidenceAt(
  root: string,
  pkg: PackageInfo,
  file: string,
  seen: Set<string>,
): { record?: Evidence; problem?: string } {
  const where = `${pkg.dir}/${EVIDENCE_DIR}/${file}`;
  const { record, why } = readRecord(join(root, pkg.dir, EVIDENCE_DIR, file));
  if (!record) return { problem: `${where}: ${why ?? ""}` };
  const task = file.slice(0, -".record".length);
  if (record.package !== pkg.name || record.task !== task)
    return {
      problem: `${where}: the record names ${record.package}#${record.task}, not ${pkg.name}#${task}`,
    };
  const key = `${record.package}#${record.task}`;
  if (seen.has(key))
    return { problem: `${where}: another record already claims ${key}` };
  seen.add(key);
  return { record };
}

/** The evidence on disk, and what could not be read as evidence. */
export function readEvidence(root: string): {
  evidence: Evidence[];
  unreadable: string[];
} {
  const evidence: Evidence[] = [];
  const unreadable: string[] = [];
  const seen = new Set<string>();
  for (const pkg of listPackages(root)) {
    const dir = join(root, pkg.dir, EVIDENCE_DIR);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".record")) continue;
      const found = evidenceAt(root, pkg, file, seen);
      if (found.record) evidence.push(found.record);
      else unreadable.push(found.problem ?? file);
    }
  }
  return { evidence, unreadable };
}
