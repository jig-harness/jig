/** Reuse the drive's proof that a later bot post adds no new finding. */
import { isTransparentFollowUp } from "../drive/bot-confirmation.ts";
import { qualifyingOutcome } from "../drive/outcome.ts";

export interface ResolutionComment {
  /** The comment's node ID; null where the answer held none. */
  id: string | null;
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
