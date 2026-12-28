// The privileged step copies artifacts. It does not run the built programs.
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { cli } from "../../lib/cli.ts";
import { HubInstallError, locked, removeStages } from "./staging.ts";

export const INSTALL_ROOT = "/opt/jig";
const COMMIT = /^[0-9a-f]{40}$/;
export const COMMIT_FILE = "source-commit";

function protectedDirectory(dir: string, uid: number): void {
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022) !== 0)
    throw new HubInstallError(
      `${dir} must be a protected directory owned by user ${uid}`,
    );
}

function hasCommit(dir: string, commit: string): boolean {
  const marker = join(dir, COMMIT_FILE);
  return (
    lstatSync(marker, { throwIfNoEntry: false })?.isFile() === true &&
    readFileSync(marker, "utf8") === `${commit}\n`
  );
}

/** Read-only preflight, repeated under the destination lock before copying. */
export function installedPrograms(
  root: string,
  commit: string,
): string | undefined {
  if (!COMMIT.test(commit))
    throw new HubInstallError("Expected a full Git commit ID");
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  if (!stat.isDirectory())
    throw new HubInstallError(`${root} must be a directory`);
  for (const name of readdirSync(root)) {
    if (COMMIT.test(name) && name !== commit)
      throw new HubInstallError(
        `A different commit is already installed at ${join(root, name)}`,
      );
  }
  const target = join(root, commit);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing === undefined) return undefined;
  if (!existing.isDirectory() || !hasCommit(target, commit))
    throw new HubInstallError(`${target} is not a complete hub installer copy`);
  return target;
}

/** Copy bytes as the installing user and give readers only read/execute access. */
function copyPrograms(from: string, to: string): void {
  for (const name of readdirSync(from)) {
    const source = join(from, name);
    const target = join(to, name);
    const stat = lstatSync(source);
    if (stat.isDirectory()) {
      mkdirSync(target, { mode: 0o755 });
      copyPrograms(source, target);
      chmodSync(target, 0o755);
    } else if (stat.isFile()) {
      copyFileSync(source, target);
      chmodSync(target, (stat.mode & 0o100) !== 0 ? 0o755 : 0o644);
    } else {
      throw new HubInstallError(
        `Unexpected file type in the built programs: ${source}`,
      );
    }
  }
}

export async function installPrograms(
  root: string,
  uid: number,
  commit: string,
  built?: string,
): Promise<string> {
  if (!COMMIT.test(commit))
    throw new HubInstallError("Expected a full Git commit ID");
  protectedDirectory(dirname(root), uid);
  if (lstatSync(root, { throwIfNoEntry: false }) === undefined) {
    try {
      mkdirSync(root, { mode: 0o755 });
      chmodSync(root, 0o755);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  protectedDirectory(root, uid);
  return locked(root, () => {
    const installed = installedPrograms(root, commit);
    removeStages(root, ".jig-copy-");
    if (installed !== undefined) {
      protectedDirectory(installed, uid);
      return installed;
    }
    if (
      built === undefined ||
      !lstatSync(built).isDirectory() ||
      !hasCommit(built, commit)
    )
      throw new HubInstallError(`No completed build for ${commit}`);
    const staged = mkdtempSync(join(root, ".jig-copy-"));
    const target = join(root, commit);
    try {
      copyPrograms(built, staged);
      chmodSync(staged, 0o755);
      renameSync(staged, target);
      return target;
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
  });
}

if (import.meta.main)
  cli(async () => {
    const [commit, built, ...extra] = process.argv.slice(2);
    if (process.getuid?.() !== 0 || !commit || extra.length > 0)
      throw new HubInstallError(
        "The hub installer copy step requires root and a commit ID",
      );
    console.log(await installPrograms(INSTALL_ROOT, 0, commit, built));
    return 0;
  });
