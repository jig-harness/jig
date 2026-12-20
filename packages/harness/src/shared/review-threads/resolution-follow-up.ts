/** Reuse the drive's proof that a later bot post adds no new finding. */
import { isTransparentFollowUp } from "../drive/bot-confirmation.ts";
import { qualifyingOutcome } from "../drive/outcome.ts";

export interface ResolutionComment {
  author: string;
  at: number;
  body: string | null;
}

/** Whether `comment` only confirms an outcome the thread already has. */
export const transparentFollowUp = (comment: ResolutionComment): boolean =>
  isTransparentFollowUp(
    { authorLogin: comment.author, body: comment.body },
    qualifyingOutcome,
  );
