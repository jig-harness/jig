/**
 * Verified local sources for pinned Git catalog bundles and trusted inline
 * study directories.
 *
 * Reuses `history.ts`'s isolated object-store environment (`GIT_NO_LAZY_FETCH=1`,
 * `GIT_NO_REPLACE_OBJECTS=1`, Git >= 2.45) and cryptographically verifies the
 * commit, every traversed tree and every read blob against their Git object
 * identifiers.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { registerCleanup } from "../../../plugin/shared/cleanup.ts";
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import { ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { type Bounded, runBounded } from "../bounded-child.ts";
import { sha256 } from "../canonical.ts";
import {
  COMMIT_ID,
  gitEnvironment,
  objectsDirectory,
  usableVersion,
} from "../history.ts";
import type { SanitizePolicy } from "../sanitize.ts";
import { normalizeRepository } from "../store/identity.ts";
import {
  type GitTreeEntry,
  gitObjectId,
  MAX_ASSET_BYTES,
  parseGitTree,
  readConfinedLocalFile,
  safeLstat,
  scanStaticImports,
  validateSafeRelativePath,
} from "./paths.ts";
import { validateProcedureDefinition } from "./schema.ts";
import {
  CATALOG_VERSION,
  type ProcedureDefinition,
  type ResolveOutcome,
  resolveFailed,
} from "./types.ts";
import { parseStrictYaml } from "./yaml.ts";

const DEADLINE_MS = 60_000;
const MOST_BYTES = 16 * 1024 * 1024;
const MAX_TRANSITIVE_IMPORTS = 64;
const QUALIFIED_NAME = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)+$/;
const NESTED_CATALOG_NAMES = new Set(["catalog.yaml", "catalog.yml"]);

export interface VerifiedFile {
  path: string;
  bytes: Uint8Array;
  sha256: string;
}

export interface PackageReader {
  readonly origin: "catalog" | "inline";
  readonly source: string;
  readonly revision: string | null;
  readonly treeId: string | null;
  readFile(
    relativePath: string,
    field: string,
  ): Promise<ResolveOutcome<VerifiedFile>>;
  close(): void;
}

export interface CatalogBundleHandle {
  readonly repository: string;
  readonly revision: string;
  readonly treeId: string;
  readonly catalogPath: string;
  readonly catalogSha256: string;
  readonly catalogBytes: number;
  lookupProcedure(
    qualifiedName: string,
  ): ResolveOutcome<{ definitionPath: string; packageDir: string }>;
  readRepoFile(
    relativePath: string,
    field: string,
  ): Promise<ResolveOutcome<VerifiedFile>>;
  packageReader(packageDir: string, definitionPath?: string): PackageReader;
  close(): void;
}

type GitRun = (
  args: string[],
  options?: { input?: string; mostBytes?: number },
) => Promise<Outcome<Bounded, "child-failed">>;

function resolveObjectsDir(
  gitDir: string,
  location: string,
): ResolveOutcome<string> {
  const resolved = resolve(gitDir);
  const top = safeLstat(resolved, undefined, location);
  if (!top.ok) return top;
  let candidate = resolved;
  if (top.value?.isDirectory()) {
    const nested = safeLstat(join(resolved, ".git"), undefined, location);
    if (!nested.ok) return nested;
    if (nested.value !== undefined) candidate = join(resolved, ".git");
  }
  const objects = objectsDirectory(candidate);
  return objects.ok
    ? objects
    : resolveFailed(
        "unreadable",
        `${location}: local Git object store could not be opened`,
        { location, cause: objects.failure },
      );
}

const BATCH_CHECK_HEADER = /^([0-9a-f]+) (commit|tree|blob|tag) (\d+)$/;

function verifyBatchCheckHeader(
  line: string,
  oid: string,
  expectedType: "commit" | "tree" | "blob",
  location: string,
  maxBytes: number,
): ResolveOutcome<true> {
  if (line === `${oid} missing`) {
    return resolveFailed(
      "missing-file",
      `${location}: pinned Git object ${oid} is missing`,
      { location },
    );
  }
  const match = BATCH_CHECK_HEADER.exec(line);
  if (match === null || match[1] !== oid) {
    return resolveFailed(
      "unreadable",
      `${location}: unexpected git cat-file header for ${oid}`,
      { location },
    );
  }
  const actualType = match[2];
  if (actualType !== expectedType) {
    return resolveFailed(
      "tampered",
      `${location}: expected Git ${expectedType} at ${oid}, found ${actualType}`,
      { location },
    );
  }
  const statedSize = Number(match[3]);
  if (!Number.isSafeInteger(statedSize) || statedSize > maxBytes) {
    return resolveFailed(
      "unreadable",
      `${location}: Git ${expectedType} ${oid} exceeds size limit`,
      { location },
    );
  }
  return ok(true);
}

async function readVerifiedGitObject(
  git: GitRun,
  oid: string,
  expectedType: "commit" | "tree" | "blob",
  algorithm: "sha1" | "sha256",
  location: string,
  maxBytes: number = MOST_BYTES,
): Promise<ResolveOutcome<Uint8Array>> {
  const check = await git(["cat-file", "--batch-check"], {
    input: `${oid}\n`,
  });
  if (!check.ok) {
    return resolveFailed(
      "unreadable",
      `${location}: pinned Git object ${oid} could not be inspected`,
      { location, cause: check.failure },
    );
  }
  const headerLine = Buffer.from(check.value.bytes).toString("ascii").trim();
  const headerOk = verifyBatchCheckHeader(
    headerLine,
    oid,
    expectedType,
    location,
    maxBytes,
  );
  if (!headerOk.ok) return headerOk;
  const raw = await git(["cat-file", expectedType, oid], {
    mostBytes: maxBytes,
  });
  if (!raw.ok) {
    return resolveFailed(
      "unreadable",
      `${location}: could not read Git ${expectedType} ${oid}`,
      { location, cause: raw.failure },
    );
  }
  if (raw.value.more) {
    return resolveFailed(
      "unreadable",
      `${location}: Git ${expectedType} ${oid} exceeds size limit`,
      { location },
    );
  }
  const computed = gitObjectId(expectedType, raw.value.bytes, algorithm);
  if (computed !== oid) {
    return resolveFailed(
      "tampered",
      `${location}: Git ${expectedType} ${oid} failed hash verification (got ${computed})`,
      { location },
    );
  }
  return ok(raw.value.bytes);
}

function validateCatalogEntry(
  name: string,
  rel: unknown,
  location: string,
): ResolveOutcome<string> {
  const field = `procedures.${name}`;
  if (!QUALIFIED_NAME.test(name) || name.length > 128) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} is not a valid qualified procedure name`,
      { field, location },
    );
  }
  const safe = validateSafeRelativePath(rel, field, location);
  if (!safe.ok) return safe;
  if (!safe.value.endsWith(".yaml") && !safe.value.endsWith(".yml")) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must point to a .yaml or .yml file`,
      { field, location },
    );
  }
  if (NESTED_CATALOG_NAMES.has(posix.basename(safe.value))) {
    return resolveFailed(
      "nested-source",
      `${field} in ${location} must not point to a nested catalog`,
      { field, location },
    );
  }
  return ok(safe.value);
}

function parseCatalogManifest(
  text: string,
  location: string,
): ResolveOutcome<ReadonlyMap<string, string>> {
  const parsed = parseStrictYaml(text, location);
  if (!parsed.ok) return parsed;
  if (!isMapping(parsed.value)) {
    return resolveFailed("invalid-type", `${location} must be a YAML mapping`, {
      location,
    });
  }
  const unknown = Object.keys(parsed.value).find(
    (k) => k !== "version" && k !== "procedures",
  );
  if (unknown !== undefined) {
    return resolveFailed(
      "unknown-key",
      `${location} has unknown key ${JSON.stringify(unknown)}`,
      { field: unknown, location },
    );
  }
  if (parsed.value.version !== CATALOG_VERSION) {
    return resolveFailed(
      "invalid-type",
      `${location}.version must be ${CATALOG_VERSION}`,
      { field: "version", location },
    );
  }
  if (!isMapping(parsed.value.procedures)) {
    return resolveFailed(
      "invalid-type",
      `${location}.procedures must be a mapping of qualified names to definition paths`,
      { field: "procedures", location },
    );
  }

  const map = new Map<string, string>();
  for (const [name, rel] of Object.entries(parsed.value.procedures)) {
    const validated = validateCatalogEntry(name, rel, location);
    if (!validated.ok) return validated;
    map.set(name, validated.value);
  }
  return ok(map);
}

async function initIsolatedGit(
  objects: string,
  algorithm: "sha1" | "sha256",
  location: string,
): Promise<ResolveOutcome<{ git: GitRun; close: () => void }>> {
  let tempDir: string;
  try {
    tempDir = mkdtempSync(join(tmpdir(), "jig-catalog-"));
  } catch (error) {
    return resolveFailed(
      "unreadable",
      `${location}: failed to create isolated temporary Git directory`,
      { location, cause: error },
    );
  }
  const cleanup = registerCleanup(() =>
    rmSync(tempDir, { recursive: true, force: true }),
  );
  const close = () => cleanup[Symbol.dispose]();
  const env = gitEnvironment(objects);
  const git: GitRun = (args, options = {}) =>
    runBounded(["git", `--git-dir=${tempDir}`, ...args], {
      cwd: tempDir,
      env,
      mostBytes: MOST_BYTES,
      deadlineMs: DEADLINE_MS,
      ...options,
    });

  const versionOut = await git(["version"]);
  if (!versionOut.ok) {
    close();
    return resolveFailed("unreadable", `${location}: git could not be run`, {
      location,
      cause: versionOut.failure,
    });
  }
  if (
    usableVersion(Buffer.from(versionOut.value.bytes).toString("utf8")) === null
  ) {
    close();
    return resolveFailed(
      "unreadable",
      `${location}: git 2.45 or newer is required`,
      { location },
    );
  }
  const init = await git([
    "init",
    "--quiet",
    "--bare",
    "--template=",
    `--object-format=${algorithm}`,
    "--initial-branch=none",
    tempDir,
  ]);
  if (!init.ok) {
    close();
    return resolveFailed(
      "unreadable",
      `${location}: failed to initialize isolated bare Git directory`,
      { location, cause: init.failure },
    );
  }
  return ok({ git, close });
}

function classifyTreeEntry(
  entry: GitTreeEntry | undefined,
  isLast: boolean,
  prefixPath: string,
  fullPath: string,
  field: string,
  location: string,
): ResolveOutcome<{ kind: "tree" | "blob"; oid: string }> {
  if (entry === undefined) {
    return resolveFailed(
      "missing-file",
      `${field} in ${location} references missing file ${JSON.stringify(fullPath)}`,
      { field, location },
    );
  }
  if (entry.mode === "120000" || entry.mode === "160000") {
    const what = entry.mode === "120000" ? "symbolic link" : "Git submodule";
    return resolveFailed(
      "symlink-refused",
      `${field} in ${location} encounters a ${what} at ${JSON.stringify(prefixPath)}`,
      { field, location },
    );
  }
  if (!isLast) {
    return entry.mode === "40000" || entry.mode === "040000"
      ? ok({ kind: "tree", oid: entry.oid })
      : resolveFailed(
          "missing-file",
          `${field} in ${location}: ${JSON.stringify(prefixPath)} is not a directory`,
          { field, location },
        );
  }
  return entry.mode === "100644" || entry.mode === "100755"
    ? ok({ kind: "blob", oid: entry.oid })
    : resolveFailed(
        "invalid-type",
        `${field} in ${location}: ${JSON.stringify(fullPath)} is not a regular file`,
        { field, location },
      );
}

function decodeUtf8(
  bytes: Uint8Array,
  location: string,
): ResolveOutcome<string> {
  try {
    return ok(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    return resolveFailed("invalid-yaml", `${location} is not valid UTF-8`, {
      location,
      cause: error,
    });
  }
}

/** Open a verified local Git catalog bundle at an exact immutable commit SHA. */
export async function openCatalogBundle(input: {
  gitDir: string;
  repository: string;
  revision: string;
  location?: string | undefined;
}): Promise<ResolveOutcome<CatalogBundleHandle>> {
  const repository = normalizeRepository(input.repository);
  const location =
    input.location ?? `${repository}@${input.revision || "<unpinned>"}`;

  if (typeof input.revision !== "string" || !COMMIT_ID.test(input.revision)) {
    return resolveFailed(
      "missing-pin",
      `${location}: catalog revision must be a full lowercase immutable commit hash`,
      { field: "revision", location },
    );
  }
  const algorithm: "sha1" | "sha256" =
    input.revision.length === 40 ? "sha1" : "sha256";
  const oidBytes: 20 | 32 = algorithm === "sha1" ? 20 : 32;

  const objects = resolveObjectsDir(input.gitDir, location);
  if (!objects.ok) return objects;
  const isolated = await initIsolatedGit(objects.value, algorithm, location);
  if (!isolated.ok) return isolated;
  const { git, close } = isolated.value;

  const commitBytes = await readVerifiedGitObject(
    git,
    input.revision,
    "commit",
    algorithm,
    location,
  );
  if (!commitBytes.ok) {
    close();
    return commitBytes;
  }
  const treeId = /^tree ([0-9a-f]+)\n/.exec(
    Buffer.from(commitBytes.value).toString("latin1"),
  )?.[1];
  if (treeId === undefined || treeId.length !== input.revision.length) {
    close();
    return resolveFailed(
      "tampered",
      `${location}: verified commit does not name a valid tree`,
      { location },
    );
  }

  const treeCache = new Map<string, readonly GitTreeEntry[]>();
  const loadTree = async (
    oid: string,
  ): Promise<ResolveOutcome<readonly GitTreeEntry[]>> => {
    const cached = treeCache.get(oid);
    if (cached !== undefined) return ok(cached);
    const bytes = await readVerifiedGitObject(
      git,
      oid,
      "tree",
      algorithm,
      location,
    );
    if (!bytes.ok) return bytes;
    const parsed = parseGitTree(bytes.value, oidBytes, location);
    if (parsed.ok) treeCache.set(oid, parsed.value);
    return parsed;
  };

  const readRepoFile = async (
    relativePath: string,
    field: string,
  ): Promise<ResolveOutcome<VerifiedFile>> => {
    const valid = validateSafeRelativePath(relativePath, field, location);
    if (!valid.ok) return valid;
    const segments = valid.value.split("/");
    let currentTreeOid = treeId;

    for (let i = 0; i < segments.length; i++) {
      const entries = await loadTree(currentTreeOid);
      if (!entries.ok) return entries;
      const entry = entries.value.find(
        (item) => item.name === (segments[i] ?? ""),
      );
      const step = classifyTreeEntry(
        entry,
        i === segments.length - 1,
        segments.slice(0, i + 1).join("/"),
        valid.value,
        field,
        location,
      );
      if (!step.ok) return step;
      if (step.value.kind === "tree") {
        currentTreeOid = step.value.oid;
        continue;
      }
      const blob = await readVerifiedGitObject(
        git,
        step.value.oid,
        "blob",
        algorithm,
        location,
        MAX_ASSET_BYTES,
      );
      return blob.ok
        ? ok({
            path: valid.value,
            bytes: blob.value,
            sha256: sha256(blob.value),
          })
        : blob;
    }
    return resolveFailed(
      "missing-file",
      `${field} in ${location} was not found`,
      {
        field,
        location,
      },
    );
  };

  const catalogFile = await readRepoFile("catalog.yaml", "catalog.yaml");
  if (!catalogFile.ok) {
    close();
    return catalogFile;
  }
  const catalogText = decodeUtf8(catalogFile.value.bytes, "catalog.yaml");
  if (!catalogText.ok) {
    close();
    return catalogText;
  }
  const catalogMap = parseCatalogManifest(catalogText.value, "catalog.yaml");
  if (!catalogMap.ok) {
    close();
    return catalogMap;
  }

  return ok({
    repository,
    revision: input.revision,
    treeId,
    catalogPath: "catalog.yaml",
    catalogSha256: catalogFile.value.sha256,
    catalogBytes: catalogFile.value.bytes.byteLength,
    lookupProcedure(qualifiedName) {
      const defPath = catalogMap.value.get(qualifiedName);
      if (defPath === undefined) {
        return resolveFailed(
          "missing-file",
          `catalog ${repository}@${input.revision} has no procedure named ${JSON.stringify(qualifiedName)}`,
          { field: "uses", location: "catalog.yaml" },
        );
      }
      const dir = posix.dirname(defPath);
      return ok({
        definitionPath: defPath,
        packageDir: dir === "." ? "" : dir,
      });
    },
    readRepoFile,
    packageReader(packageDir, definitionPath) {
      const loc =
        definitionPath ??
        (packageDir ? `${packageDir}/procedure.yaml` : "procedure.yaml");
      return {
        origin: "catalog",
        source: repository,
        revision: input.revision,
        treeId,
        async readFile(relativePath, field) {
          const valid = validateSafeRelativePath(relativePath, field, loc);
          if (!valid.ok) return valid;
          const file = await readRepoFile(
            packageDir ? `${packageDir}/${valid.value}` : valid.value,
            field,
          );
          return file.ok
            ? ok({
                path: valid.value,
                bytes: file.value.bytes,
                sha256: file.value.sha256,
              })
            : file;
        },
        close() {
          // Temporary bare Git directory is owned by the parent handle.
        },
      };
    },
    close,
  });
}

/** Look up, read, parse and validate a catalog procedure definition from an open bundle. */
export async function loadCatalogDefinition(
  bundle: CatalogBundleHandle,
  qualifiedName: string,
  options: {
    allowedReaders?: readonly string[] | undefined;
    sanitizePolicy?: SanitizePolicy | undefined;
  } = {},
): Promise<
  ResolveOutcome<{
    definitionPath: string;
    packageDir: string;
    definitionFile: VerifiedFile;
    rawDefinition: Record<string, unknown>;
    definition: ProcedureDefinition;
  }>
> {
  const lookedUp = bundle.lookupProcedure(qualifiedName);
  if (!lookedUp.ok) return lookedUp;
  const { definitionPath, packageDir } = lookedUp.value;
  const defFile = await bundle.readRepoFile(definitionPath, "definition");
  if (!defFile.ok) return defFile;
  const defText = decodeUtf8(defFile.value.bytes, definitionPath);
  if (!defText.ok) return defText;
  const parsed = parseStrictYaml(defText.value, definitionPath);
  if (!parsed.ok) return parsed;
  const def = validateProcedureDefinition(parsed.value, definitionPath, {
    allowedReaders: options.allowedReaders,
    expectedName: qualifiedName,
    forbidCatalogFields: true,
    sanitizePolicy: options.sanitizePolicy,
  });
  if (!def.ok) return def;
  return ok({
    definitionPath,
    packageDir,
    definitionFile: defFile.value,
    rawDefinition: parsed.value as Record<string, unknown>,
    definition: def.value,
  });
}

/** Open a trusted inline study directory for reading procedure assets without symlinks or escapes. */
export function openInlineDirectory(input: {
  rootDir: string;
  sourceLabel: string;
}): ResolveOutcome<PackageReader> {
  const inspected = safeLstat(input.rootDir, undefined, input.sourceLabel);
  if (!inspected.ok) return inspected;
  const stat = inspected.value;
  if (stat === undefined) {
    return resolveFailed(
      "missing-file",
      `${input.sourceLabel}: trusted directory does not exist`,
      { location: input.sourceLabel },
    );
  }
  if (stat.isSymbolicLink()) {
    return resolveFailed(
      "symlink-refused",
      `${input.sourceLabel}: trusted directory must not be a symbolic link`,
      { location: input.sourceLabel },
    );
  }
  if (!stat.isDirectory()) {
    return resolveFailed(
      "invalid-type",
      `${input.sourceLabel}: trusted directory path is not a directory`,
      { location: input.sourceLabel },
    );
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(input.rootDir);
  } catch (error) {
    return resolveFailed(
      "unreadable",
      `${input.sourceLabel}: trusted directory could not be resolved`,
      { location: input.sourceLabel, cause: error },
    );
  }
  return ok({
    origin: "inline",
    source: input.sourceLabel,
    revision: null,
    treeId: null,
    readFile: async (relativePath, field) =>
      readConfinedLocalFile(realRoot, relativePath, field, input.sourceLabel),
    close() {
      // Inline reader holds no temporary resources.
    },
  });
}

async function loadNextImports(
  reader: PackageReader,
  importedPaths: readonly string[],
  visited: Map<string, VerifiedFile>,
  queue: VerifiedFile[],
  location: string,
): Promise<ResolveOutcome<true>> {
  for (const nextPath of importedPaths) {
    if (visited.has(nextPath)) continue;
    if (visited.size >= MAX_TRANSITIVE_IMPORTS) {
      return resolveFailed(
        "unreadable",
        `${location}: check program exceeds ${MAX_TRANSITIVE_IMPORTS} imported files`,
        { field: "check.program", location },
      );
    }
    const nextFile = await reader.readFile(nextPath, "check.program");
    if (!nextFile.ok) return nextFile;
    visited.set(nextFile.value.path, nextFile.value);
    queue.push(nextFile.value);
  }
  return ok(true);
}

/** Read the check entry program and every transitively imported package-local source file. */
export async function collectProgramAssets(
  reader: PackageReader,
  entryPath: string,
  location: string,
): Promise<
  ResolveOutcome<{ entry: VerifiedFile; imports: readonly VerifiedFile[] }>
> {
  const entry = await reader.readFile(entryPath, "check.program");
  if (!entry.ok) return entry;

  const visited = new Map<string, VerifiedFile>([
    [entry.value.path, entry.value],
  ]);
  const queue: VerifiedFile[] = [entry.value];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    const importedPaths = scanStaticImports(
      current.path,
      current.bytes,
      "check.program",
      location,
    );
    if (!importedPaths.ok) return importedPaths;
    const loaded = await loadNextImports(
      reader,
      importedPaths.value,
      visited,
      queue,
      location,
    );
    if (!loaded.ok) return loaded;
  }

  const imports = [...visited.values()]
    .filter((file) => file.path !== entry.value.path)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return ok({ entry: entry.value, imports });
}
