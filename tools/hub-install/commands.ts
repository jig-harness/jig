// Scope: the small command and file boundaries the installer uses. Every
// privileged operation names its command and captures its output, so a failure
// names what did not work without putting secret values on a command line.
import {
  closeSync,
  fsyncSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  fchmodSync,
  fchownSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { STAGING_PREFIX } from "./layout.ts";
import { HubInstallError } from "./staging.ts";

export interface RunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
  readonly timeoutMs?: number;
  readonly uid?: number;
  readonly gid?: number;
}

export interface Ran {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type Runner = (command: readonly string[], options?: RunOptions) => Ran;

export const runCommand: Runner = (command, options = {}) => {
  const child = Bun.spawnSync([...command], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    stdin:
      options.input === undefined
        ? "ignore"
        : new TextEncoder().encode(options.input),
    stdout: "pipe",
    stderr: "pipe",
    timeout: options.timeoutMs ?? 120_000,
    ...(options.uid === undefined ? {} : { uid: options.uid }),
    ...(options.gid === undefined ? {} : { gid: options.gid }),
  });
  return {
    exitCode: child.exitCode,
    stdout: child.stdout.toString(),
    stderr: child.stderr.toString(),
  };
};

export function mustRun(
  runner: Runner,
  command: readonly string[],
  what: string,
  options?: RunOptions,
): Ran {
  const ran = runner(command, options);
  if (ran.exitCode !== 0)
    throw new HubInstallError(
      `${what} failed${ran.exitCode === null ? "" : ` (exit ${ran.exitCode})`}${
        ran.stderr.trim() ? `: ${ran.stderr.trim()}` : ""
      }`,
    );
  return ran;
}

/** Whether lstat found a file with the exact ownership and mode required. */
export function ownedRegularFile(
  stat: Stats,
  uid: number,
  mode: number,
): boolean {
  return (
    stat.isFile() &&
    stat.nlink === 1 &&
    stat.uid === uid &&
    (stat.mode & 0o777) === mode
  );
}

/** Write a whole file beside its destination, then rename it into place. */
export function writeWhole(
  path: string,
  data: string | Uint8Array,
  options: {
    readonly mode: number;
    readonly uid?: number;
    readonly gid?: number;
  },
): void {
  const dir = dirname(path);
  removeStagingFiles(dir);
  const temp = join(dir, `${STAGING_PREFIX}${randomBytes(6).toString("hex")}`);
  const fd = openSync(temp, "wx", options.mode);
  try {
    writeFileSync(fd, data);
    const uid = options.uid;
    if (uid !== undefined) {
      const gid = options.gid ?? uid;
      if (uid !== process.getuid?.() || gid !== process.getgid?.())
        fchownSync(fd, uid, gid);
    }
    fchmodSync(fd, options.mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  try {
    const directory = openSync(dir, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch {
    // The rename is already durable on the containing file system.
  }
}

/** Remove only the temporary files this installer writes beside its targets. */
export function removeStagingFiles(dir: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names)
    if (
      name.startsWith(STAGING_PREFIX) &&
      /^[a-f0-9]{12}$/.test(name.slice(STAGING_PREFIX.length))
    )
      rmSync(join(dir, name), { force: true });
}

export function removeStagingFilesIn(dirs: readonly string[]): void {
  for (const dir of dirs) removeStagingFiles(dir);
}

export class InstallLockError extends HubInstallError {}
