const FILE_ERRORS = new Set([
  "EACCES",
  "EBADF",
  "EIO",
  "EISDIR",
  "EMFILE",
  "ENOENT",
  "ENOSPC",
  "ENOTDIR",
  "EPERM",
  "EPIPE",
  "EROFS",
]);

/** Report known operating-system codes without including paths or raw input. */
export function ioReason(action: string, error: unknown): string {
  const code =
    error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && FILE_ERRORS.has(code)
    ? `${action} (${code}).`
    : `${action}.`;
}
