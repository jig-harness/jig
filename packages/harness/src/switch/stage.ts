// Scope: one release as a folder on this machine: `jig`, the signed list, the
// plugin for work from a hub and the dispatcher. It is written under a name
// nothing uses, held to the list and flushed to the disk before it gets the
// name that the installation record will say. Nothing changes it afterwards.
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Files, filesOf, modeOf } from "../archive.ts";
import { openRegularFile, readRegularSync } from "../bounded.ts";
import { digestOf, digestOfOpen } from "../digest.ts";
import {
  programFile,
  readManifest,
  type ReleasedFile,
  type ReleaseManifest,
  trustedKey,
} from "../manifest.ts";
import { pluginTreeDigest } from "../plugin-tree.ts";
import type { InstalledSet } from "../record.ts";
import { incompatible, ok, type Outcome, type Refusal } from "../refusal.ts";
import { type Caller, readTrusted, withTrusted } from "../trusted-file.ts";
import { STAGING, syncPath } from "./durable.ts";

const PROGRAM_MAX = 512 * 1024 * 1024;
const ARCHIVE_MAX = 256 * 1024 * 1024;

/** The parts of a release that are folders here, each with a file without which it is none. */
const FOLDERS = {
  plugin: "runtime/standalone-harness.ts",
  dispatcher: "main.js",
} as const;
type FolderPart = keyof typeof FOLDERS;
const FOLDER_PARTS: readonly FolderPart[] = ["plugin", "dispatcher"];

/** A release whose signature and contents were checked, with the file of this platform. */
export interface Release {
  readonly folder: string;
  readonly bytes: Buffer;
  readonly digest: string;
  readonly build: ReleasedFile;
  readonly manifest: ReleaseManifest;
}

/** Copies the release's program, whose digest is taken from what was written. */
function stageProgram(release: Release, staged: string): Refusal | undefined {
  const { name, digest } = release.build;
  const opened = openRegularFile(
    join(release.folder, name),
    `the release's ${name}`,
    PROGRAM_MAX,
    true,
  );
  if (!opened.ok) return incompatible(opened.problem);
  const program = join(staged, "jig");
  try {
    const out = openSync(program, "wx+", 0o700);
    try {
      const buffer = Buffer.allocUnsafe(1 << 20);
      let total = 0;
      for (;;) {
        const size = readSync(opened.fd, buffer, 0, buffer.length, null);
        if (size === 0) break;
        total += size;
        if (total > opened.stat.size) break;
        for (let written = 0; written < size; )
          written += writeSync(out, buffer, written, size - written);
      }
      if (total !== opened.stat.size)
        return incompatible(`the release's ${name} changed while read`);
      if (digestOfOpen(out) !== digest)
        return incompatible(`the release's ${name} is not the build it signs`);
      fsyncSync(out);
    } finally {
      closeSync(out);
    }
    chmodSync(program, 0o555);
    return undefined;
  } finally {
    closeSync(opened.fd);
  }
}

/** The files of one folder part, when its archive is the one the list names. */
function partFiles(release: Release, part: FolderPart): Outcome<Files> {
  const file = release.manifest.parts[part].files.find(
    (each) => each.platform === undefined,
  );
  if (file === undefined)
    return incompatible(`the release names no archive of its ${part}`);
  const read = readRegularSync(
    join(release.folder, file.name),
    `the release's ${file.name}`,
    ARCHIVE_MAX,
    true,
  );
  if (!read.ok) return incompatible(read.problem);
  if (read.bytes.length !== file.size || digestOf(read.bytes) !== file.digest)
    return incompatible(`the release's ${file.name} is not the one it signs`);
  const unpacked = filesOf(read.bytes);
  return !unpacked.ok || unpacked.value.has(FOLDERS[part])
    ? unpacked
    : incompatible(
        `the release's ${part} has no ${FOLDERS[part]}, so this jig cannot use it`,
      );
}

/** Writes one folder part, flushes it and holds it to the digest the list signs. */
function stageFolder(
  release: Release,
  part: FolderPart,
  staged: string,
): Refusal | undefined {
  const files = partFiles(release, part);
  if (!files.ok) return files;
  const root = join(staged, part);
  const folders = new Set([root]);
  mkdirSync(root, { mode: 0o700 });
  for (const [name, content] of files.value) {
    const path = join(root, name);
    // No archive holds a path that leads out of it (archive.ts).
    for (let at = dirname(path); !folders.has(at); at = dirname(at))
      folders.add(at);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, content, { flag: "wx", mode: modeOf(content) & 0o555 });
    syncPath(path);
  }
  for (const folder of folders) syncPath(folder);
  const tree = pluginTreeDigest(root);
  if (!tree.ok) return tree;
  return tree.value === release.manifest.parts[part].tree
    ? undefined
    : incompatible(`the release's ${part} is not the folder it signs`);
}

/** A complete copy of the release in `dir`, on the disk, under a name nothing uses yet. */
export function stageRelease(dir: string, release: Release): Outcome<string> {
  const staged = mkdtempSync(join(dir, STAGING));
  const list = join(staged, "manifest.json");
  writeFileSync(list, release.bytes, { flag: "wx", mode: 0o444 });
  syncPath(list);
  const problem =
    stageProgram(release, staged) ??
    stageFolder(release, "plugin", staged) ??
    stageFolder(release, "dispatcher", staged);
  if (problem !== undefined) {
    rmSync(staged, { recursive: true, force: true });
    return problem;
  }
  syncPath(staged);
  return ok(staged);
}

/** Gives the copy the name the record will say. */
export function publishStaged(staged: string, target: string): void {
  renameSync(staged, target);
  syncPath(dirname(target));
}

/** The set a release's folder holds, as the record names it. */
export function setIn(
  folder: string,
  { build, digest, manifest }: Pick<Release, "build" | "digest" | "manifest">,
): InstalledSet {
  const { jig, plugin, dispatcher } = manifest.parts;
  return {
    sequence: manifest.sequence,
    harness: {
      path: join(folder, "jig"),
      digest: build.digest,
      version: jig.version,
    },
    manifest: { path: join(folder, "manifest.json"), digest },
    plugin: { path: join(folder, "plugin"), digest: plugin.tree },
    dispatcher: {
      path: join(folder, "dispatcher"),
      digest: dispatcher.tree,
    },
  };
}

/** The fields of a record that name its set. */
export const setOf = ({
  sequence,
  harness: { path, digest, version },
  manifest,
  plugin,
  dispatcher,
}: InstalledSet): InstalledSet => ({
  sequence,
  harness: { path, digest, version },
  manifest: { path: manifest.path, digest: manifest.digest },
  plugin: { path: plugin.path, digest: plugin.digest },
  dispatcher: { path: dispatcher.path, digest: dispatcher.digest },
});

/** Why something in the folder of one part could be changed by another user, or `undefined`. Its files are read by programs that check no owner. */
function openProblem(
  root: string,
  what: string,
  { uid }: Caller,
): Refusal | undefined {
  if (uid === undefined) return undefined;
  for (const name of ["", ...readdirSync(root, { recursive: true })]) {
    const path = join(root, String(name));
    const stat = lstatSync(path);
    if (stat.uid !== uid && stat.uid !== 0)
      return incompatible(`${what} holds ${path}, which is another user's`);
    if (!stat.isSymbolicLink() && (stat.mode & 0o022) !== 0)
      return incompatible(
        `${what} holds ${path}, which its group or others can write`,
      );
  }
  return undefined;
}

/** Why the folder of one part is not as it was installed, or `undefined`. */
export function folderProblem(
  set: Pick<InstalledSet, "plugin" | "dispatcher">,
  part: "plugin" | "dispatcher",
  caller: Caller,
): Refusal | undefined {
  const { path, digest } = set[part];
  const what = `the installed ${part}`;
  // The place and the owner are held to the rules of every trusted file.
  const entry = withTrusted(
    join(path, FOLDERS[part]),
    what,
    caller,
    () => undefined,
  );
  if (!entry.ok) return entry;
  const tree = pluginTreeDigest(path);
  if (!tree.ok) return tree;
  return tree.value === digest
    ? openProblem(path, what, caller)
    : incompatible(`${what} was changed after the install`);
}

/**
 * Why a set on this machine cannot be put in force, or `undefined`: every file
 * of it is as the record says, and its list is signed by the trusted key and
 * names exactly these parts.
 */
export function setProblem(
  set: InstalledSet,
  key: string,
  { caller, platform }: { readonly caller: Caller; readonly platform: string },
): Refusal | undefined {
  const list = readTrusted(
    set.manifest.path,
    "the installed release list",
    caller,
  );
  if (!list.ok) return list;
  if (digestOf(list.value) !== set.manifest.digest)
    return incompatible("the release list was changed after the install");
  const trusted = trustedKey(key);
  const manifest = trusted.ok
    ? readManifest(list.value, trusted.value)
    : trusted;
  if (!manifest.ok) return manifest;
  const build = programFile(manifest.value, platform);
  if (!build.ok) return build;
  const signed = setIn(dirname(set.manifest.path), {
    build: build.value,
    digest: set.manifest.digest,
    manifest: manifest.value,
  });
  if (!isDeepStrictEqual(signed, setOf(set)))
    return incompatible(
      "the installation record and the release list name different sets",
    );
  const program = withTrusted(
    set.harness.path,
    "the installed harness",
    caller,
    (fd) => digestOfOpen(fd),
  );
  if (!program.ok) return program;
  if (program.value !== set.harness.digest)
    return incompatible("the installed harness was changed after the install");
  for (const part of FOLDER_PARTS) {
    const problem = folderProblem(set, part, caller);
    if (problem !== undefined) return problem;
  }
  return undefined;
}
