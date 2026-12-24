/** Write this machine's marker into a review comment that was just posted. */
import { fail } from "../../../../../plugin/shared/cli.ts";
import { decodeJson, isRecord } from "../../../../../plugin/shared/guards.ts";
import { type AgentMark, markedBody, verifiedMark } from "./agent-mark.ts";
import { ghOrExit } from "./gh.ts";

/** A comment as GitHub answered its creation: the text it stored, not the text sent. */
export interface PostedComment {
  readonly id: string;
  readonly number: number;
  readonly url: string;
  readonly body: string;
}

/** The fields under their REST names or their GraphQL ones. */
export function postedComment(label: string, answer: string): PostedComment {
  const value = decodeJson(answer, isRecord, "the posted review comment");
  const id = value.node_id ?? value.id;
  const number = value.node_id === undefined ? value.databaseId : value.id;
  const url = value.html_url ?? value.url;
  const { body } = value;
  if (
    typeof id !== "string" ||
    typeof number !== "number" ||
    typeof url !== "string" ||
    typeof body !== "string"
  )
    fail(
      1,
      `${label}: GitHub's answer does not name the comment it posted, so the comment carries no marker`,
      "Look at the thread before posting again: the comment may be there.",
    );
  return { id, number, url, body };
}

/**
 * The marker needs the comment's ID, so it goes in with a second write. When
 * that write fails the comment stands without a marker, and a person resolves
 * its thread.
 */
export async function markComment(
  label: string,
  repository: string,
  comment: PostedComment,
  mark: AgentMark,
): Promise<void> {
  const stored = await ghOrExit(
    label,
    [
      "api",
      "-X",
      "PATCH",
      `repos/${repository}/pulls/comments/${comment.number}`,
      "--input",
      "-",
      "-q",
      ".body",
    ],
    {
      stdin: JSON.stringify({
        body: markedBody(comment.id, comment.body, mark),
      }),
    },
  );
  if (verifiedMark(comment.id, stored) === null)
    fail(
      1,
      `${label}: GitHub changed the marked text of ${comment.url}, so its marker does not verify; a person resolves the thread`,
    );
}
