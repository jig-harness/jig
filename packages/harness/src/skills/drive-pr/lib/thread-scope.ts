/**
 * The drive's thread scope, stated out of band. A drive run with
 * `--bots-only` exports `$DRIVE_PR_BOTS_ONLY=1`, and every pass it runs
 * inherits it, so the pass's own gate (`drive-status.ts`) counts exactly the
 * threads the driver's reads count, whatever flags the pass remembers to add.
 * The variable only narrows: it never turns an explicit `--bots-only` off.
 */
const VARIABLE = "DRIVE_PR_BOTS_ONLY";

/** Set (or clear) the scope every pass of this drive inherits. */
export function exportThreadScope(botsOnly: boolean): void {
  if (botsOnly) process.env[VARIABLE] = "1";
  else delete process.env[VARIABLE];
}

/**
 * Whether the drive this process runs under counts bot-started threads only.
 * Read only under a drive (`$DRIVE_PR_TARGET` set), whose gate refuses a
 * pull request other than the one it drives.
 */
export function inheritedBotsOnly(): boolean {
  return (
    process.env[VARIABLE] === "1" && process.env.DRIVE_PR_TARGET !== undefined
  );
}

/**
 * This process's environment without the drive's thread scope, for a read
 * that must count every open thread whatever the drive counts.
 */
export function envWithoutThreadScope(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env[VARIABLE];
  return env;
}
