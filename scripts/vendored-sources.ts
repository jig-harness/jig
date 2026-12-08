// Scope: the installed dependency files a vendored copy is made from. A
// vendored copy (a `generated:` entry of the change-area catalog whose
// command copies a file out of node_modules) is only as good as its source,
// and an installed file can be edited in place on the machine. The record
// `.config/vendored-sources.yaml` pins, per package, the lockfile's integrity
// for the pinned version and the sha256 of each installed file a copy is
// taken from, as published. `verify` runs ahead of the copy and its freshness
// check; it fails when the installed package is not the locked version or an
// installed file differs from its published bytes, and says to reinstall, so
// a modified dependency is never copied into the repository. `record` writes
// the record from the package's published tarball after the tarball matches
// the lockfile's integrity.
//
//   bun scripts/vendored-sources.ts verify <package>... [--file <path-in-package>]... [--root <dir>]
//   bun scripts/vendored-sources.ts record <package> [--tarball <file>]
//       [--file <path-in-package>]... [--root <dir>]
//
// The record is read and written without any vendored copy: a broken copy
// must not make this guard fail as if the outputs were stale.
//
// Exit 0 when it verified or recorded, 2 otherwise. Never 1: the generated
// file runner reads 1 as "stale" and would then offer the regenerate
// command, the remedy a modified dependency must not get; 2 shows this
// script's own message.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cli, strictOptions } from "../lib/cli.ts";
import { isRecord } from "../lib/record.ts";

const RECORD = ".config/vendored-sources.yaml";
const USAGE =
  "usage: vendored-sources.ts verify <package>... [--file <path>]... [--root <dir>]\n       vendored-sources.ts record <package> [--tarball <file>] [--file <path>]... [--root <dir>]";
const FETCH_DEADLINE_MS = 60_000;

const DEFAULT_HEADER = `# The published bytes of the installed dependency files that vendored copies
# are made from. \`bun scripts/vendored-sources.ts verify <package>\` checks the
# installed files against this record before a copy or its freshness check
# runs, so a modified installed file is never copied into the repository.
#
# After bumping a dependency here, run
# \`bun scripts/vendored-sources.ts record <package>\`: it downloads the
# published tarball, checks it against bun.lock's integrity and rewrites the
# package's entry. Then run the copy command of the catalog entry.
`;

interface Entry {
  integrity: string;
  files: Record<string, string>;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sha512Integrity(bytes: Uint8Array): string {
  return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

/** A refusal: the message says what to do, and the command exits 2. */
interface Failure {
  error: string;
}

/** A malformed archive boundary, converted to an actionable command failure. */
class TarParseError extends Error {
  readonly code = "VENDORED_SOURCES_TAR_PARSE";
}

function failed(value: unknown): value is Failure {
  return (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    typeof value.error === "string"
  );
}

function readText(path: string, what: string): string | Failure {
  return existsSync(path)
    ? readFileSync(path, "utf8")
    : { error: `${what} not found: ${path}` };
}

/** The locked version and integrity of a top-level package, from bun.lock. */
function lockedPackage(
  root: string,
  name: string,
): { version: string; integrity: string } | Failure {
  const text = readText(join(root, "bun.lock"), "bun.lock");
  if (failed(text)) return text;
  const lock: unknown = Bun.JSONC.parse(text);
  const packages = isRecord(lock) ? lock.packages : undefined;
  const entry = isRecord(packages) ? packages[name] : undefined;
  const ident = Array.isArray(entry) ? entry[0] : undefined;
  const integrity = Array.isArray(entry) ? entry[3] : undefined;
  if (typeof ident !== "string" || typeof integrity !== "string")
    return { error: `bun.lock has no integrity for ${name}` };
  return { version: ident.slice(name.length + 1), integrity };
}

interface RecordFile {
  header: string;
  packages: Record<string, Entry>;
}

function isStringMap(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) &&
    Object.values(value).every((item) => typeof item === "string")
  );
}

/** What is wrong with one package entry of the record, or null. */
function entryProblem(name: string, entry: unknown): string | null {
  if (!isRecord(entry)) return `the entry for ${name} is not a map`;
  if (typeof entry.integrity !== "string")
    return `the entry for ${name} has no string integrity`;
  if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity))
    return `the entry for ${name} has an invalid sha512 integrity`;
  if (!isStringMap(entry.files))
    return `the entry for ${name} has no files map of strings`;
  if (Object.keys(entry.files).length === 0)
    return `the entry for ${name} lists no files, so nothing would be verified`;
  if (
    Object.values(entry.files).some((digest) => !/^[a-f0-9]{64}$/.test(digest))
  )
    return `the entry for ${name} has an invalid sha256 file digest`;
  return null;
}

/** The record's package entries, or what is malformed about them. */
function checkedPackages(data: unknown): Record<string, Entry> | Failure {
  const malformed = (problem: string): Failure => ({
    error: `${RECORD} is malformed: ${problem}. Nothing was changed; fix the file or restore it from git.`,
  });
  if (!isRecord(data)) return malformed("the top level is not a map");
  if (!isRecord(data.packages)) return malformed("`packages` is not a map");
  for (const [name, entry] of Object.entries(data.packages)) {
    const problem = entryProblem(name, entry);
    if (problem) return malformed(problem);
  }
  return data.packages as Record<string, Entry>;
}

/** The record; empty when the file does not exist yet. */
function readRecord(root: string): RecordFile | Failure {
  const path = join(root, RECORD);
  if (!existsSync(path)) return { header: DEFAULT_HEADER, packages: {} };
  const text = readFileSync(path, "utf8");
  const packagesAt = text.indexOf("packages:");
  const header =
    packagesAt >= 0 && /^\s*(?:#|$)/.test(text)
      ? text.slice(0, packagesAt)
      : DEFAULT_HEADER;
  let data: unknown;
  try {
    data = Bun.YAML.parse(text);
  } catch (error) {
    return {
      error: `${RECORD} is malformed: it is not valid YAML (${error instanceof Error ? error.message : String(error)}). Nothing was changed.`,
    };
  }
  const packages = checkedPackages(data);
  return failed(packages) ? packages : { header, packages };
}

/** A YAML scalar for `text`: plain when it reads back as the same string, else double-quoted. */
function yamlScalar(text: string): string {
  const plain = /^[A-Za-z0-9_][A-Za-z0-9_./+=-]*$/.test(text);
  const parsed: unknown = plain ? Bun.YAML.parse(`k: ${text}`) : undefined;
  return isRecord(parsed) && parsed.k === text ? text : JSON.stringify(text);
}

function writeRecord(
  root: string,
  header: string,
  packages: Record<string, Entry>,
): void {
  const lines = [header.trimEnd(), "", "packages:"];
  for (const name of Object.keys(packages).sort((left, right) =>
    left.localeCompare(right),
  )) {
    const entry = packages[name] as Entry;
    lines.push(
      `  ${yamlScalar(name)}:`,
      `    integrity: ${yamlScalar(entry.integrity)}`,
      "    files:",
    );
    for (const file of Object.keys(entry.files).sort((left, right) =>
      left.localeCompare(right),
    ))
      lines.push(
        `      ${yamlScalar(file)}: ${yamlScalar(entry.files[file] as string)}`,
      );
  }
  writeFileSync(join(root, RECORD), `${lines.join("\n")}\n`);
}

function installedVersion(root: string, name: string): string | Failure {
  const text = readText(
    join(root, "node_modules", name, "package.json"),
    `installed ${name}`,
  );
  if (failed(text)) return text;
  const manifest: unknown = JSON.parse(text);
  const version = isRecord(manifest) ? manifest.version : undefined;
  return typeof version === "string" ? version : "(no version)";
}

function verifyOne(
  root: string,
  name: string,
  record: Record<string, Entry>,
  requiredFiles: string[],
): Failure | null {
  const recorded = record[name];
  if (!recorded)
    return {
      error: `${RECORD} has no entry for ${name}. Record it: bun scripts/vendored-sources.ts record ${name} --file <path-in-package>`,
    };
  const locked = lockedPackage(root, name);
  if (failed(locked)) return locked;
  if (recorded.integrity !== locked.integrity)
    return {
      error: `${RECORD} pins another build of ${name} than bun.lock (${locked.version}). The dependency was bumped: run \`bun scripts/vendored-sources.ts record ${name}\`.`,
    };
  const installed = installedVersion(root, name);
  if (failed(installed)) return installed;
  if (installed !== locked.version)
    return {
      error: `node_modules holds ${name} ${installed}, bun.lock pins ${locked.version}. Run \`bun install\`.`,
    };
  for (const file of requiredFiles) {
    if (!(file in recorded.files))
      return {
        error: `${RECORD} does not pin ${name}/${file}. Record the exact vendored inputs before copying them.`,
      };
  }
  for (const [file, expected] of Object.entries(recorded.files)) {
    const path = join(root, "node_modules", name, file);
    const actual = existsSync(path) ? sha256(readFileSync(path)) : null;
    if (actual !== expected)
      return {
        error: `the installed dependency ${name} ${locked.version} is modified: ${file} does not match its published bytes. Remove this worktree's node_modules and reinstall with the repository's declared package manager from a clean source. Never refresh a vendored copy from it.`,
      };
  }
  return null;
}

/** The regular files of a ustar archive under `package/`, by path inside it. */
export function readTar(tar: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (let at = 0; at + 512 <= tar.length; ) {
    if (tar.subarray(at, at + 512).every((byte) => byte === 0)) break;
    const member = tarMember(tar, at);
    if (member.regular && member.name.startsWith("package/"))
      files.set(member.name.slice("package/".length), member.content);
    at = member.next;
  }
  return files;
}

function tarText(tar: Uint8Array, from: number, length: number): string {
  return (
    new TextDecoder()
      .decode(tar.subarray(from, from + length))
      .split("\0")[0] ?? ""
  );
}

function tarMember(tar: Uint8Array, at: number) {
  const rawSize = tarText(tar, at + 124, 12).trim();
  if (rawSize !== "" && !/^[0-7]+$/.test(rawSize))
    throw new TarParseError(`invalid tar size at byte ${at}`);
  const size = Number.parseInt(rawSize || "0", 8);
  if (!Number.isSafeInteger(size) || size < 0)
    throw new TarParseError(`invalid tar size at byte ${at}`);
  const prefix = tarText(tar, at + 345, 155);
  const base = tarText(tar, at, 100);
  const start = at + 512;
  const end = start + size;
  const next = start + Math.ceil(size / 512) * 512;
  if (end > tar.length || next > tar.length || next <= at)
    throw new TarParseError(`truncated tar member at byte ${at}`);
  return {
    name: prefix ? `${prefix}/${base}` : base,
    regular: ["0", ""].includes(tarText(tar, at + 156, 1)),
    content: tar.subarray(start, end),
    next,
  };
}

async function tarballBytes(
  name: string,
  version: string,
  tarball: string | undefined,
): Promise<Uint8Array<ArrayBuffer> | Failure> {
  if (tarball) return new Uint8Array(readFileSync(tarball));
  const base = name.split("/").pop();
  const url = `https://registry.npmjs.org/${name}/-/${base}-${version}.tgz`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_DEADLINE_MS),
    redirect: "error",
  });
  if (!response.ok)
    return { error: `could not download ${url}: HTTP ${response.status}` };
  return new Uint8Array(await response.arrayBuffer());
}

/** The sha256 of each listed file of a tarball's contents. */
function hashFiles(
  name: string,
  contents: Map<string, Uint8Array>,
  listed: string[],
): Record<string, string> | Failure {
  if (listed.length === 0)
    return {
      error: `no files to record for ${name}: pass --file <path-in-package>`,
    };
  const files: Record<string, string> = {};
  for (const file of listed) {
    const content = contents.get(file);
    if (!content)
      return { error: `the tarball of ${name} has no file ${file}` };
    files[file] = sha256(content);
  }
  return files;
}

/** The tarball's bytes once they match what bun.lock pins. */
async function pinnedTarball(
  name: string,
  locked: { version: string; integrity: string },
  tarball: string | undefined,
): Promise<Uint8Array<ArrayBuffer> | Failure> {
  const bytes = await tarballBytes(name, locked.version, tarball);
  if (failed(bytes)) return bytes;
  const actual = sha512Integrity(bytes);
  return actual === locked.integrity
    ? bytes
    : {
        error: `the tarball of ${name} ${locked.version} has integrity ${actual}, bun.lock has ${locked.integrity}. Nothing was recorded.`,
      };
}

async function recordOne(
  root: string,
  name: string,
  tarball: string | undefined,
  requested: string[],
): Promise<Failure | null> {
  const locked = lockedPackage(root, name);
  if (failed(locked)) return locked;
  const bytes = await pinnedTarball(name, locked, tarball);
  if (failed(bytes)) return bytes;
  const current = readRecord(root);
  if (failed(current)) return current;
  const { header, packages } = current;
  const listed = requested.length
    ? requested
    : Object.keys(packages[name]?.files ?? {});
  let contents: Map<string, Uint8Array>;
  try {
    contents = readTar(Bun.gunzipSync(bytes));
  } catch (error) {
    return {
      error: `the tarball of ${name} is malformed (${error instanceof Error ? error.message : String(error)}). Nothing was recorded.`,
    };
  }
  const files = hashFiles(name, contents, listed);
  if (failed(files)) return files;
  packages[name] = { integrity: locked.integrity, files };
  writeRecord(root, header, packages);
  console.log(`recorded ${name} ${locked.version}: ${listed.length} files`);
  return null;
}

async function dispatch(
  command: string | undefined,
  names: string[],
  root: string,
  values: { tarball?: string; file?: string[] },
): Promise<Failure | null> {
  if (command === "verify" && values.tarball) return { error: USAGE };
  if (command === "verify" && names.length > 0) {
    const current = readRecord(root);
    if (failed(current)) return current;
    const { packages } = current;
    for (const name of names) {
      const failure = verifyOne(root, name, packages, values.file ?? []);
      if (failure) return failure;
    }
    return null;
  }
  if (command === "record" && names.length === 1)
    return recordOne(
      root,
      names[0] as string,
      values.tarball,
      values.file ?? [],
    );
  return { error: USAGE };
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = strictOptions(
    {
      args: argv,
      allowPositionals: true,
      options: {
        root: { type: "string" },
        tarball: { type: "string" },
        file: { type: "string", multiple: true },
      },
    },
    USAGE,
  );
  const [command, ...names] = positionals;
  const failure = await dispatch(
    command,
    names,
    resolve(values.root ?? "."),
    values,
  );
  if (!failure) return 0;
  console.error(failure.error);
  return 2;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
