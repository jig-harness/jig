// Scope: files and directories that no other account may read or swap.
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";

/** A start the front refuses. Its message never holds a secret. */
export class FrontError extends Error {
  override name = "FrontError";
}

export const ours = (uid: number) => uid === (process.getuid?.() ?? uid);

export function readPrivate(file: string): string {
  const fd = openSync(file, "r");
  try {
    const { mode, uid } = fstatSync(fd);
    if (!ours(uid) || mode & 0o077)
      throw new FrontError(`${file} must be yours and private (mode 600)`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Nobody else may put a file in this directory or swap one on the way to it,
 * or a socket in it could be theirs. Further up, a sticky directory such as
 * `/tmp` keeps what is ours. */
export function refuseShared(directory: string): void {
  if (realpathSync(directory) !== directory)
    throw new FrontError(`${directory} must not lead through a link`);
  for (let at = directory; ; at = dirname(at)) {
    const { mode, uid } = lstatSync(at);
    const sticky = at !== directory && mode & 0o1000;
    if ((uid !== 0 && !ours(uid)) || (mode & 0o022 && !sticky))
      throw new FrontError(`${at} can be changed by another account`);
    if (at === dirname(at)) return;
  }
}

/** Verify an upstream Hub Unix socket's directory chain and (when present or
 * required) the socket itself belong to this account or root and cannot be
 * written or swapped by another account. */
export function verifyHubSocket(
  socketPath: string,
  requireExisting: boolean,
  name = "hubSocketPath",
): void {
  if (
    !isAbsolute(socketPath) ||
    socketPath.length < 2 ||
    socketPath.endsWith("/")
  )
    throw new FrontError(`${name} must be an absolute path`);
  refuseShared(dirname(socketPath));
  const stat = lstatSync(socketPath, { throwIfNoEntry: false });
  if (stat === undefined) {
    if (requireExisting) throw new FrontError(`${socketPath} is not available`);
    return;
  }
  if (stat.isSymbolicLink() || !stat.isSocket())
    throw new FrontError(`${socketPath} must be a Unix socket`);
  if ((stat.uid !== 0 && !ours(stat.uid)) || (stat.mode & 0o077) !== 0)
    throw new FrontError(
      `${socketPath} must be a private socket owned by this account or root`,
    );
}
