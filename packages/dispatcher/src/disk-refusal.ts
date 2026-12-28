// Scope: which failures say that a disk takes no writes now: it is full, over
// its quota, read only, or it failed. They say nothing against the work whose
// write was refused, and the same write may succeed later.

const CODES = new Set(["ENOSPC", "EDQUOT", "EROFS", "EIO"]);
/** What the effect journal says of them, with SQLite's extended codes. It
 * cannot open its rollback file on a disk that has no room for one. */
const SQLITE = /^SQLITE_(?:FULL|IOERR|READONLY|CANTOPEN)(?:_|$)/;

/** The code of a write that a disk refused, or undefined for another failure. */
export function diskRefusal(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined;
  const code = String(error.code);
  return CODES.has(code) || SQLITE.test(code) ? code : undefined;
}

/** What a program that this host started says of the same. */
export class DiskRefused extends Error {
  override name = "DiskRefused";
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const SAID = [
  ["No space left on device", "ENOSPC"],
  ["Disk quota exceeded", "EDQUOT"],
  ["Read-only file system", "EROFS"],
  ["Input/output error", "EIO"],
] as const;

/** The code in what git wrote to standard error. Git ends its own line with the
 * system's words. In the middle of one, or in quotes, they are the name of a
 * file, and a line that begins with `remote:` tells of the other machine. */
export function gitDiskRefusal(stderr: string): string | undefined {
  const reasons = stderr
    .split("\n")
    .map((line) => /^(?:error|fatal): .*: ([^:]+)$/.exec(line.trimEnd())?.[1]);
  return SAID.find(([words]) => reasons.includes(words))?.[1];
}

/** Write what this process also remembers. It goes on without the file when
 * the disk refuses it, and the next change writes the whole again. */
export function writeIfTaken(write: () => void) {
  try {
    write();
  } catch (error) {
    if (!diskRefusal(error)) throw error;
  }
}
