/** Reuse the drive's proof that a later bot post adds no new finding. */
import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fail, failFrom } from "../cli.ts";
import { siblingSkill } from "../consumer.ts";
import { isTransparentFollowUp } from "../drive/bot-confirmation.ts";
import { qualifyingOutcome } from "../drive/outcome.ts";
import { isRecord } from "../guards.ts";

export interface ResolutionComment {
  author: string;
  at: number;
  body: string | null;
}
export type TransparentResolutionFollowUp = (
  comment: ResolutionComment,
) => boolean;

/**
 * Whether the sibling drive skill is installed: its `scripts/` directory
 * holds its execution scripts. An absent skill stays strict; a present but
 * incomplete install is an error.
 */
function driveScriptsInstalled(drive: string): void {
  const scripts = join(drive, "scripts");
  let isDirectory: boolean;
  try {
    isDirectory = statSync(scripts).isDirectory();
  } catch (error) {
    failFrom(
      error,
      1,
      "resolve-thread: cannot inspect the drive's scripts; refusing resolution",
    );
  }
  if (!isDirectory)
    fail(
      1,
      "resolve-thread: the drive's scripts is not a directory; refusing resolution",
    );
  let names: string[];
  try {
    names = readdirSync(scripts);
  } catch (error) {
    failFrom(
      error,
      1,
      "resolve-thread: cannot read the drive's scripts; refusing resolution",
    );
  }
  if (names.length === 0)
    fail(
      1,
      "resolve-thread: the drive has no execution scripts; refusing resolution",
    );
}

/** An absent drive stays strict; a present but broken integration is an error. */
export async function resolutionFollowUp(): Promise<TransparentResolutionFollowUp> {
  const drive = siblingSkill(
    "drive-pr",
    join(import.meta.dirname, "../../skills/resolve-review-comments/scripts"),
  );
  try {
    lstatSync(drive);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return () => false;
    failFrom(error, 1, "resolve-thread: cannot inspect drive follow-up proof");
  }
  // The sibling skill's presence opts the repository in; its scripts
  // directory missing, a file or empty means a broken integration.
  driveScriptsInstalled(drive);
  return (comment) =>
    isTransparentFollowUp(
      { authorLogin: comment.author, body: comment.body },
      qualifyingOutcome,
    );
}
