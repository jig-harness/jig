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
import { repoFiles, walk } from "../../lib/files.ts";
import { type PackageInfo, parsePackage, TURBO_JSON } from "./boundaries.ts";
import { declaredNpm } from "./inputs.ts";

export const EVIDENCE_DIR = ".evidence";

/** A workspace the package checks cannot read: no root, a missing or cyclic package. */
export class EvidenceError extends Error {
  override name = "EvidenceError";
}

/** Directories under a package that are outputs, not inputs. */
const OUTPUT_DIRS = [
  "node_modules",
  "dist",
  "generated",
  EVIDENCE_DIR,
  ".turbo",
];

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
  /** The repository files the replay's tests import, directly or not. */
  reached?: string[];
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

/** Files under `dir` (relative), less the output directories, sorted. */
function inputFiles(dir: string): string[] {
  // As git lists them (tracked and untracked, not ignored): Turborepo's key
  // skips ignored files, so the digest must too.
  return repoFiles(dir)
    .filter((f) => !OUTPUT_DIRS.some((o) => f === o || f.startsWith(`${o}/`)))
    .sort();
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
  const seen = new Set<string>();
  const one = (pkgName: string): string => {
    const pkg = packages.find((p) => p.name === pkgName);
    if (!pkg) throw new EvidenceError(`no package ${pkgName}`);
    if (seen.has(pkgName))
      throw new EvidenceError(`dependency cycle at ${pkgName}`);
    seen.add(pkgName);
    const parts = [
      digestFiles(join(root, pkg.dir), inputFiles(join(root, pkg.dir))),
      ...[...pkg.deps].sort().map(one),
    ];
    seen.delete(pkgName);
    return sha256(parts.join("\n"));
  };
  return sha256([one(name), digestFiles(root, globalInputs(root))].join("\n"));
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

function isEvidence(doc: unknown): doc is Evidence {
  return (
    isRecord(doc) &&
    typeof doc.package === "string" &&
    typeof doc.task === "string" &&
    typeof doc.inputDigest === "string" &&
    (doc.status === "passed" || doc.status === "failed") &&
    typeof doc.cases === "number" &&
    typeof doc.skipped === "number"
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

/** The evidence on disk, and what could not be read as evidence. */
export function readEvidence(root: string): {
  evidence: Evidence[];
  unreadable: string[];
} {
  const evidence: Evidence[] = [];
  const unreadable: string[] = [];
  for (const pkg of listPackages(root)) {
    const dir = join(root, pkg.dir, EVIDENCE_DIR);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).sort()) {
      if (!file.endsWith(".record")) continue;
      const { record, why } = readRecord(join(dir, file));
      if (record) evidence.push(record);
      else unreadable.push(`${pkg.dir}/${EVIDENCE_DIR}/${file}: ${why ?? ""}`);
    }
  }
  return { evidence, unreadable };
}
