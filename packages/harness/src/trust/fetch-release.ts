// Scope: a release in a folder beside the running set, with its list and the
// files for this machine. Each file is held to its digest before the folder is
// used, and the install holds what it copied to them once more. A folder that a
// cut-off download left is removed by the next one.
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { openRegularFile } from "../bounded.ts";
import { digestOfOpen } from "../digest.ts";
import {
  programFile,
  type ReleasedFile,
  type ReleaseManifest,
} from "../manifest.ts";
import { harnessDir, type InstallationRecord } from "../record.ts";
import { errorName, declined, ok, type Outcome, refuse } from "../refusal.ts";
import { holdInstallLock } from "../switch/lock.ts";
import { downloadFile } from "./channel.ts";

/** Where releases are downloaded to. */
export const downloadsDir = (home: string): string =>
  join(harnessDir(home), "downloads");

function digestAt(path: string, what: string): Outcome<string> {
  const opened = openRegularFile(path, what, undefined, true);
  if (!opened.ok) return declined(opened.problem);
  try {
    return ok(digestOfOpen(opened.fd));
  } finally {
    closeSync(opened.fd);
  }
}

/** Puts one file of the release at `path`: a copy of the installed program when it is the same one, else a download. */
async function put(
  file: ReleasedFile,
  path: string,
  installed: InstallationRecord["harness"] | undefined,
): Promise<Outcome<void>> {
  if (installed?.digest === file.digest && existsSync(installed.path))
    copyFileSync(installed.path, path);
  else {
    process.stderr.write(
      `jig: downloading ${file.name} (${Math.ceil(file.size / 1_000_000)} MB)\n`,
    );
    const got = await downloadFile(file, path);
    if (!got.ok) return got;
  }
  const digest = digestAt(path, file.name);
  if (!digest.ok) return digest;
  return digest.value === file.digest
    ? ok(undefined)
    : declined(
        `${file.name} was changed: it is not the file that the signed list names`,
      );
}

/** The files of `manifest` that this machine needs. */
function filesFor(
  manifest: ReleaseManifest,
  platform: string,
): Outcome<readonly ReleasedFile[]> {
  const program = programFile(manifest, platform);
  if (!program.ok) return program;
  const { plugin, dispatcher } = manifest.parts;
  return ok([program.value, ...plugin.files, ...dispatcher.files]);
}

/** How the folder of one download begins. */
const ONE = "release-";

/** Whether `dir` is a folder itself. Behind a link somebody else's files may lie. */
const isFolder = (dir: string): boolean =>
  lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;

/** Removes what downloads left that were killed, and nothing else. The caller holds the lock of `dir`. */
function clear(dir: string): void {
  for (const left of readdirSync(dir))
    if (left.startsWith(ONE))
      rmSync(join(dir, left), { recursive: true, force: true });
}

/** The same when nothing is downloaded, unless another command downloads now. */
export async function clearDownloads(home: string): Promise<void> {
  const dir = downloadsDir(home);
  if (!isFolder(dir)) return;
  const lock = await holdInstallLock(dir);
  if (!lock.ok) return;
  using _held = lock.value;
  clear(dir);
}

/** Downloads the release into a folder of its own and hands that to `use`. The folder goes when `use` has ended. */
export async function withDownloaded<T>(
  {
    home,
    platform,
    installed,
    whenHeld = () => undefined,
  }: {
    readonly home: string;
    readonly platform: string;
    readonly installed: InstallationRecord["harness"] | undefined;
    /** Called once the folder for downloads is this process's alone. */
    readonly whenHeld?: () => void;
  },
  {
    bytes,
    manifest,
  }: {
    readonly bytes: Buffer;
    readonly manifest: ReleaseManifest;
  },
  use: (folder: string) => Promise<Outcome<T>>,
): Promise<Outcome<T>> {
  const files = filesFor(manifest, platform);
  if (!files.ok) return files;
  const dir = downloadsDir(home);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (error) {
    return unwritable(dir, error);
  }
  if (!isFolder(dir))
    return refuse(
      "invalid-request",
      `${dir} is not a folder of its own, so it is left alone; remove it and try again. Nothing was installed`,
    );
  // The lock of this folder alone: nothing else waits for a slow network.
  const lock = await holdInstallLock(dir);
  if (!lock.ok)
    return refuse(
      "dependency-unavailable",
      "another upgrade is downloading on this machine; try again when it has ended",
    );
  using _held = lock.value;
  whenHeld();
  try {
    clear(dir);
    const folder = mkdtempSync(join(dir, ONE));
    try {
      writeFileSync(join(folder, "manifest.json"), bytes, { flag: "wx" });
      for (const file of files.value) {
        const got = await put(file, join(folder, file.name), installed);
        if (!got.ok)
          return {
            ...got,
            reason: `${got.reason}; nothing was installed`,
          };
      }
      return await use(folder);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  } catch (error) {
    return unwritable(dir, error);
  }
}

const unwritable = (dir: string, error: unknown) =>
  refuse(
    "dependency-unavailable",
    `the release could not be downloaded to ${dir} (${errorName(error)}); nothing was installed`,
  );
