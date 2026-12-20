/**
 * The tracker port's comment facts: a comment as pickup reads it, as the
 * fleet metrics and the claim marker read it (with its author's trust), and
 * as the dispatcher reads a person's answer to a pickup's decision (with its
 * author, its link and its last edit).
 */

/** A user of the tracker: its own id and the name it shows. */
export interface TrackerUser {
  id: string;
  name: string;
}

export interface IssueComment {
  body: string;
  createdAt?: string;
  /** The author's login (the name the tracker shows, where it has no login); absent when the tracker names none. */
  author?: string;
  /**
   * The relationship the tracker reports for this author. GitHub's
   * association describes membership or collaboration and can include readers.
   * Other trackers give their nearest equivalent or `UNKNOWN`.
   */
  authorAssociation?: string;
  /** True when the signed-in credential wrote the comment, which the tracker may not vouch for by association. */
  self?: boolean;
}

/** The association of a comment whose author the tracker cannot vouch for. */
export const UNKNOWN_ASSOCIATION = "UNKNOWN";

export interface CommentFact {
  /** The tracker's own id for the comment, which `deleteComment` takes. */
  id?: string;
  body: string;
  createdAt: string;
  /**
   * The author is a verified repository writer or non-guest team/project
   * member. Only a trusted comment may carry a marker or authorization the
   * tooling acts on: anyone able to comment could otherwise post a
   * marker-shaped line.
   */
  trusted: boolean;
  /**
   * True when the author's write permission or membership could not be
   * verified (for example a transient permission-lookup failure or unreadable
   * membership). When set, `trusted` is always `false`, and verdict readers
   * treat a newest verdict comment as `invalid` rather than skipping it.
   */
  unverifiedAuthority?: boolean;
  /** The author's association in `IssueComment.authorAssociation`'s words, where the adapter reads it. */
  association?: string;
  /** Whether the signed-in credential wrote the comment. */
  self?: boolean;
  /**
   * The author's verified repository write permission: `null` when it could
   * not be read and `false` for a verified non-writer. Authorship is not
   * permission, so a decision a kind records as write-verified reads this
   * even for the reader's own comment, where `trusted` alone would count it.
   */
  authorRepositoryWriter?: boolean | null;
  /**
   * True for the adapter's own write whose permission the forge cannot read
   * (its app bot token's comment, or its own comment the forge names no
   * author for). The read-back proves the adapter wrote it, so it authorizes
   * the adapter's own records (a waiver) and never a person's verdict.
   */
  ownReadBack?: boolean;
  /**
   * Who wrote the comment, where the adapter names comment authors
   * (`Tracker.commentAuthors`); `null` when the tracker names no user (a
   * deleted account, an integration). Absent from an adapter that cannot
   * name one.
   */
  author?: TrackerUser | null;
  /** A link a person opens to read the comment; absent when the tracker gives none. */
  url?: string;
  /** When the comment was last edited; `null` or absent when it never was. */
  editedAt?: string | null;
}

/** A comment found by a text search, with the issue it sits on. */
export interface FoundComment extends CommentFact {
  issue: string;
}

/** Every comment on one issue, and the tracker id to post a reply to. */
export interface IssueComments {
  uuid: string;
  comments: CommentFact[];
}

/** Editing a comment in place, which an adapter may not support. */
export interface TrackerCommentEdits {
  /** Replace the body of the comment `CommentFact.id` names. */
  editComment?(
    issue: string,
    id: string,
    body: string,
    signal?: AbortSignal,
  ): Promise<void>;
}
