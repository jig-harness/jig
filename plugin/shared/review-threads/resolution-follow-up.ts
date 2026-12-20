/** Reuse the drive's proof that a later bot post adds no new finding. */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { runningCompiled } from "../bun-child.ts";
import { fail, failFrom } from "../cli.ts";
import { siblingSkill } from "../consumer.ts";
import { isTransparentFollowUp } from "../drive/bot-confirmation.ts";
import { qualifyingOutcome } from "../drive/outcome.ts";
import { isRecord } from "../guards.ts";
import { siblingScript } from "../sibling-script.ts";

export interface ResolutionComment {
  author: string;
  at: number;
  body: string | null;
}
export type TransparentResolutionFollowUp = (
  comment: ResolutionComment,
) => boolean;

/** An absent drive stays strict; a present but broken integration is an error. */
export async function resolutionFollowUp(): Promise<TransparentResolutionFollowUp> {
  const drive = siblingSkill(
    "drive-pr",
    join(import.meta.dirname, "../../skills/resolve-review-comments/scripts"),
  );
  try {
    if (!runningCompiled()) lstatSync(drive);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return () => false;
    failFrom(error, 1, "resolve-thread: cannot inspect drive follow-up proof");
  }
  // The sibling skill's presence opts the repository in; one without a
  // script to run is a broken integration.
  if (siblingScript(drive, "drive") === null)
    fail(
      1,
      "resolve-thread: the drive has no execution scripts; refusing resolution",
    );
  return (comment) =>
    isTransparentFollowUp(
      { authorLogin: comment.author, body: comment.body },
      qualifyingOutcome,
    );
}
